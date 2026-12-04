import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { otherIdentity as providerIdentity } from "../../../packages/identity/src/other.ts";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import type { IdentityInput, IdentityPlan } from "../../../packages/identity/src/types.ts";
import {
  identifyParse,
  BASE_IDENTITY_POLICY_VERSION,
  identityKey,
  identitySweep,
  reviseIdentity,
  type IdentityResolver,
} from "../src/identity-store.ts";
import { publishParse, publishParseStatements } from "./harness.ts";
import { identitySweepCandidatesSql } from "../../../packages/storage-d1/src/core/identity-sweep-sql.ts";
import { settledTest } from "./support/settle.ts";
const legacyCandidates = readFileSync(
  new URL("../../../packages/storage-d1/test/fixtures/identity-sweep-legacy.sql", import.meta.url),
  "utf8",
);
async function compareVpassCandidates() {
  const old = await db.prepare(legacyCandidates).bind("vpass", 8).all();
  const current = await db.prepare(identitySweepCandidatesSql(true)).bind("vpass", 8).all();
  expect(current.results).toEqual(old.results);
  return current.results;
}
// Storage tests deliberately do not depend on a provider policy PR.
function otherIdentity(input: IdentityInput): IdentityPlan {
  const unit = input.instrument ?? input.currency;
  return {
    account: {
      key: [input.sourceAccount],
      label: "Synthetic account",
      role: "deposit",
      status: "provider-local",
      reason: "synthetic-test-policy",
    },
    instruments: unit
      ? [
          {
            role: "unit",
            kind: "money",
            namespace: "iso4217",
            scope: "global",
            value: unit,
            label: unit,
            status: "identified",
            reason: "synthetic-test-policy",
            details: {},
          },
        ]
      : [],
    issues: [],
  };
}

let mf: Miniflare;
let db: D1Database;
const migrationDir = new URL("../../../packages/storage-d1/migrations/core/", import.meta.url);
function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let pending = "";
  for (const line of sql.split("\n")) {
    if (line.trimStart().startsWith("--")) continue;
    pending += line + "\n";
    const trigger = /CREATE TRIGGER/i.test(pending);
    if ((!trigger && /;\s*$/.test(line)) || (trigger && /END;\s*$/.test(line))) {
      statements.push(pending);
      pending = "";
    }
  }
  if (pending.trim()) throw new Error("unparsed migration remainder");
  return statements.filter((s) => s.trim());
}
function assertDb(value: unknown): asserts value is D1Database {
  if (!value || typeof value !== "object" || !("prepare" in value) || !("batch" in value))
    throw new Error("invalid D1 binding");
}
// Started while the module loads, never in a hook (test/support/settle.ts).
mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('test'); } };",
    compatibilityDate: "2026-09-07",
    d1Databases: ["DB"],
  }),
);
await mf.ready;
const test = settledTest();
beforeAll(async () => {
  const binding: unknown = await mf.getD1Database("DB");
  assertDb(binding);
  db = binding;
  await db.exec(`CREATE TABLE sources(id TEXT PRIMARY KEY,provider TEXT);
CREATE TABLE ingest_clients(id TEXT PRIMARY KEY,active INTEGER);
CREATE TABLE producers(id TEXT PRIMARY KEY);
CREATE TABLE fetch_runs(id INTEGER PRIMARY KEY,source_id TEXT,acquisition_session_id INTEGER,producer_id TEXT,first_recorded_at_ms INTEGER);
CREATE TABLE fetch_run_annotations(fetch_run_id INTEGER,annotation_kind TEXT);
CREATE VIEW financial_fetch_runs AS SELECT * FROM fetch_runs WHERE source_id<>'kogane-synthetic' AND NOT EXISTS(SELECT 1 FROM fetch_run_annotations a WHERE a.fetch_run_id=fetch_runs.id AND a.annotation_kind='exclude_from_financial_views');
CREATE TABLE acquisition_sessions(id INTEGER PRIMARY KEY,external_session_id TEXT);
CREATE TABLE fetch_run_seals(fetch_run_id INTEGER);
CREATE TABLE fetch_run_reports(fetch_run_id INTEGER,report_kind TEXT,normalized_outcome TEXT,started_at_ms INTEGER,completed_at_ms INTEGER);
CREATE TABLE fetch_units(id INTEGER PRIMARY KEY,fetch_run_id INTEGER,unit_key TEXT);
CREATE TABLE fetch_unit_reports(fetch_unit_id INTEGER,report_kind TEXT,normalized_outcome TEXT,safe_failure_code TEXT);
CREATE TABLE fetch_artifacts(id INTEGER PRIMARY KEY,fetch_run_id INTEGER,source_id TEXT,dataset TEXT,artifact_key TEXT,fetch_unit_id INTEGER,declared_media_type TEXT,fetched_at_ms INTEGER,recorded_at_ms INTEGER,sha256 TEXT,artifact_role TEXT);
CREATE TABLE raw_objects(sha256 TEXT PRIMARY KEY,byte_size INTEGER,blob_key TEXT);
CREATE TABLE fetch_run_ranges(id INTEGER PRIMARY KEY,fetch_run_id INTEGER,range_kind TEXT,start_value TEXT,end_value TEXT);
CREATE TABLE artifact_ranges(id INTEGER PRIMARY KEY,fetch_artifact_id INTEGER,range_kind TEXT,start_value TEXT,end_value TEXT);`);
  await db.exec(`ALTER TABLE fetch_runs ADD COLUMN source_run_key TEXT DEFAULT 'default';
ALTER TABLE acquisition_sessions ADD COLUMN producer_id TEXT;
ALTER TABLE acquisition_sessions ADD COLUMN external_id_namespace TEXT;
ALTER TABLE fetch_units ADD COLUMN unit_kind TEXT DEFAULT 'card';
ALTER TABLE fetch_artifacts ADD COLUMN format_id TEXT;
ALTER TABLE fetch_artifacts ADD COLUMN format_version TEXT;`);
  for (const name of [
    "0017_observation_pipeline.sql",
    "0018_identity.sql",
    "0019_identity_seal_provenance.sql",
    "0020_vpass_identity_binding.sql",
    "0021_vpass_binding_lookup_plan.sql",
    "0022_identity_current_run_plan.sql",
    "0023_account_connections.sql",
    "0024_observation_decimals.sql",
    "0025_parse_coverage.sql",
    "0026_publication_gate.sql",
    "0029_decision_log.sql",
    "0037_unit_scope_eligibility.sql",
    "0117_account_mapping_roles.sql",
    "0118_identity_unit_scope_eligibility.sql",
  ]) {
    for (const sql of splitSql(readFileSync(new URL(name, migrationDir), "utf8")))
      await db.prepare(sql).run();
  }
  await db.batch([
    db.prepare(
      "INSERT INTO sources VALUES('smbc-bank','synthetic'),('v-point','synthetic'),('mizuho-bank','synthetic'),('sbi-shinsei-bank','synthetic'),('myjcb','synthetic')",
    ),
    db.prepare("INSERT INTO producers VALUES('synthetic-producer'),('other-producer')"),
  ]);
}, 30000);
afterAll(async () => {
  await mf?.dispose();
});

/** Each distinct SQL text of the seeding helpers, prepared once: a `prepare`
 * and a `bind` are each a synchronous round trip to workerd, and the helpers
 * write the same few statements for every run they seed. `bind` returns a new
 * statement and leaves the prepared one unbound. */
const prepared = new Map<string, D1PreparedStatement>();
function prepare(sql: string): D1PreparedStatement {
  let statement = prepared.get(sql);
  if (!statement) prepared.set(sql, (statement = db.prepare(sql)));
  return statement;
}

async function vpass(id: number, ordinal = "card-001", withObservation = true) {
  await seed(id, 0, "vpass");
  await db.batch(vpassStatements(id, ordinal, withObservation));
  return { ...parse(id, "vpass"), producer_id: "collector-r2-importer" };
}
/** What `vpass` writes after `seed`, in its order. */
function vpassStatements(id: number, ordinal: string, withObservation: boolean) {
  return [
    prepare("INSERT OR IGNORE INTO sources VALUES('vpass','synthetic')"),
    prepare("INSERT OR IGNORE INTO producers VALUES('collector-r2-importer')"),
    prepare("UPDATE fetch_runs SET producer_id='collector-r2-importer' WHERE id=?").bind(id),
    prepare(
      "UPDATE acquisition_sessions SET producer_id='collector-r2-importer',external_id_namespace='vpass-worker-card-v1' WHERE id=?",
    ).bind(id),
    prepare(
      "INSERT INTO fetch_units(id,fetch_run_id,unit_key,unit_kind) VALUES(?,?,?,'card')",
    ).bind(id, id, ordinal),
    prepare("UPDATE fetch_artifacts SET fetch_unit_id=? WHERE id=?").bind(id, id),
    ...(withObservation
      ? [
          prepare(
            "INSERT INTO transaction_observations(parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(?,?,'JPY','$',?)",
          ).bind(
            id,
            `vpass:${ordinal}`,
            JSON.stringify({
              trustedVpassBinding: { cardToken: `vpass-card-v1-${"f".repeat(64)}` },
            }),
          ),
        ]
      : []),
  ];
}
async function sidecar(
  id: number,
  financial: number,
  token = `vpass-card-v1-${"a".repeat(64)}`,
  ordinal = "card-001",
  sealed = true,
) {
  await db.batch(sidecarStatements(id, financial, token, ordinal));
  if (sealed) await sealStatement(id).run();
}
/** What `sidecar` writes before its seal, in its order. */
function sidecarStatements(id: number, financial: number, token: string, ordinal: string) {
  return [
    prepare(
      "INSERT INTO fetch_runs(id,source_id,producer_id,acquisition_session_id,source_run_key) VALUES(?,'vpass','collector-r2-importer',?,?)",
    ).bind(id, financial, `${ordinal}-vpass-card-binding-v1`),
    prepare(
      "INSERT INTO fetch_units(id,fetch_run_id,unit_key,unit_kind) VALUES(?,?,?,'card')",
    ).bind(id, id, token),
    prepare("INSERT INTO fetch_run_reports VALUES(?,'terminal','success',0,0)").bind(id),
    prepare("INSERT INTO fetch_unit_reports VALUES(?,'terminal','success',NULL)").bind(id),
    prepare(
      "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,fetch_unit_id,artifact_role,format_id,format_version) VALUES(?,?,'vpass','card-identity-binding','card-identity-binding.json',?,'collector_derived','vpass-card-identity-binding-json','1')",
    ).bind(id, id, id),
  ];
}
function sealStatement(id: number) {
  return prepare("INSERT INTO fetch_run_seals VALUES(?)").bind(id);
}

test("Vpass missing sidecars complete at baseline; late sealed binding upgrades with pinned evidence", async () => {
  const financial = await vpass(500);
  expect(await identifyParse(db, financial, providerIdentity)).toBe(1);
  expect(await count("identity_run_seals")).toBe(1);
  expect(await identitySweep(db, providerIdentity, 8, "vpass")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  expect(await compareVpassCandidates()).toEqual([]);
  const before = await db
    .prepare(
      "SELECT sa.reference_json FROM current_identity_observations o JOIN source_accounts sa ON sa.id=o.source_account_id WHERE parse_run_id=500",
    )
    .first<string>("reference_json");
  expect(JSON.parse(before!)).toEqual(["vpass:card-001", "fetch-run", "500"]);
  await sidecar(1500, 500, undefined, undefined, false);
  expect(await count("trusted_vpass_card_bindings")).toBe(0);
  expect(await compareVpassCandidates()).toEqual([]);
  await db.prepare("INSERT INTO fetch_run_seals VALUES(1500)").run();
  expect(await compareVpassCandidates()).toMatchObject([{ id: 500, required_policy: 2 }]);
  expect((await identitySweep(db, providerIdentity, 8, "vpass")).identifiedRuns).toBe(1);
  const pin = await db
    .prepare("SELECT * FROM identity_vpass_bindings")
    .first<{ binding_artifact_id: number; card_token: string }>();
  expect(pin?.binding_artifact_id).toBe(1500);
  expect(pin?.card_token).toBe(`vpass-card-v1-${"a".repeat(64)}`);
  expect(
    await db
      .prepare("SELECT policy_version FROM current_identity_observations WHERE parse_run_id=500")
      .first<number>("policy_version"),
  ).toBe(2);
  expect(await identifyParse(db, financial, providerIdentity)).toBe(0);
  const oldCandidates = await db.prepare(legacyCandidates).bind("vpass", 8).all();
  const updatedCandidates = await db
    .prepare(identitySweepCandidatesSql(true))
    .bind("vpass", 8)
    .all();
  expect(updatedCandidates.results).toEqual(oldCandidates.results);
  expect(updatedCandidates.meta.rows_read).toBeLessThan(oldCandidates.meta.rows_read / 2);
  console.info("sealed Vpass synthetic D1 rows_read", {
    legacy: oldCandidates.meta.rows_read,
    updated: updatedCandidates.meta.rows_read,
  });
  for (const sql of [
    "UPDATE identity_vpass_bindings SET card_token=card_token",
    "DELETE FROM identity_vpass_bindings",
    "INSERT OR REPLACE INTO identity_vpass_bindings SELECT * FROM identity_vpass_bindings",
  ])
    await expect(db.prepare(sql).run()).rejects.toThrow();
});

test("trusted Vpass token survives ordinal and run changes, never consuming forged provider extra", async () => {
  const next = await vpass(501, "card-002");
  await sidecar(1501, 501, undefined, "card-002");
  await identifyParse(db, next, providerIdentity);
  const rows = await db
    .prepare(
      "SELECT DISTINCT source_account_id FROM current_identity_observations WHERE parse_run_id IN(500,501)",
    )
    .all();
  expect(rows.results).toHaveLength(1);
  const other = await vpass(502);
  await sidecar(1502, 502, `vpass-card-v1-${"b".repeat(64)}`);
  await identifyParse(db, other, providerIdentity);
  expect(
    (
      await db
        .prepare(
          "SELECT DISTINCT source_account_id FROM current_identity_observations WHERE parse_run_id IN(500,502)",
        )
        .all()
    ).results,
  ).toHaveLength(2);
});

// Ten complete Miniflare provenance scenarios need more than Bun's default
// five seconds on CI; a timeout also terminates the shared worker for later tests.
test("Vpass binding rejects mismatched provenance, ambiguous units, and unsuccessful ownership", async () => {
  const changes = [
    "UPDATE fetch_runs SET producer_id='other-producer' WHERE id=?",
    "UPDATE fetch_runs SET acquisition_session_id=500 WHERE id=?",
    "UPDATE fetch_runs SET source_run_key='card-002-vpass-card-binding-v1' WHERE id=?",
    "UPDATE fetch_runs SET source_id='smbc-bank' WHERE id=?",
    "UPDATE fetch_artifacts SET format_version='2' WHERE id=?",
    "UPDATE fetch_artifacts SET fetch_unit_id=500 WHERE id=?",
    "UPDATE fetch_unit_reports SET normalized_outcome='partial' WHERE fetch_unit_id=?",
    "UPDATE fetch_run_reports SET normalized_outcome='failure' WHERE fetch_run_id=?",
    "UPDATE fetch_units SET unit_key='vpass-card-v1-invalid' WHERE id=?",
  ];
  for (let i = 0; i < changes.length; i++) {
    const id = 520 + i;
    const financial = await vpass(id);
    await sidecar(id + 1000, id);
    await db
      .prepare(changes[i]!)
      .bind(id + 1000)
      .run();
    expect(await count("trusted_vpass_card_bindings", `financial_artifact_id=${id}`)).toBe(0);
    await identifyParse(db, financial, providerIdentity);
    expect(
      await db
        .prepare("SELECT policy_version FROM current_identity_observations WHERE parse_run_id=?")
        .bind(id)
        .first<number>("policy_version"),
    ).toBe(1);
  }
  const ambiguous = await vpass(540);
  await sidecar(1540, 540);
  await db
    .prepare(
      "INSERT INTO fetch_units(id,fetch_run_id,unit_key,unit_kind) VALUES(2540,1540,?,'card')",
    )
    .bind(`vpass-card-v1-${"c".repeat(64)}`)
    .run();
  expect(await count("trusted_vpass_card_bindings", "financial_artifact_id=540")).toBe(0);
  await identifyParse(db, ambiguous, providerIdentity);
  const fakeRun = await identityKey("ir", [540, 2]);
  await db.prepare("INSERT INTO identity_runs VALUES(?,540,2,'synthetic')").bind(fakeRun).run();
  await expect(
    db
      .prepare("INSERT INTO identity_vpass_bindings VALUES(?,540,1540,?)")
      .bind(fakeRun, `vpass-card-v1-${"a".repeat(64)}`)
      .run(),
  ).rejects.toThrow();
}, 30000);

test("manual fallback decisions survive Vpass evidence upgrade and invalidated evidence is not current", async () => {
  const financial = await vpass(550);
  await identifyParse(db, financial, providerIdentity);
  const mapping = await db
    .prepare(
      "SELECT m.* FROM current_account_mappings m JOIN current_identity_observations o ON o.source_account_id=m.source_account_id WHERE o.parse_run_id=550",
    )
    .first<{ source_account_id: string; account_id: string; revision: number }>();
  await reviseIdentity(db, {
    kind: "account",
    referenceId: mapping!.source_account_id,
    targetId: mapping!.account_id,
    expectedRevision: mapping!.revision,
    reason: "synthetic manual decision",
  });
  await sidecar(1550, 550);
  await identifyParse(db, financial, providerIdentity);
  expect(
    await db
      .prepare("SELECT source_account_id FROM current_identity_observations WHERE parse_run_id=550")
      .first<string>("source_account_id"),
  ).toBe(mapping!.source_account_id);
  await db
    .prepare(
      "UPDATE fetch_unit_reports SET safe_failure_code='synthetic-invalidated' WHERE fetch_unit_id=1550",
    )
    .run();
  expect(
    await db
      .prepare("SELECT policy_version FROM current_identity_observations WHERE parse_run_id=550")
      .first<number>("policy_version"),
  ).toBe(1);
});

test("Vpass pinned decisions resume and concurrent invocations remain idempotent", async () => {
  const financial = await vpass(560);
  await sidecar(1560, 560);
  expect(await identifyParse(db, financial, providerIdentity, 2, 1)).toBe(1);
  expect(await count("current_identity_observations", "parse_run_id=560")).toBe(0);
  await Promise.all([
    identifyParse(db, financial, providerIdentity),
    identifyParse(db, financial, providerIdentity),
  ]);
  expect(await count("current_identity_observations", "parse_run_id=560")).toBe(1);
  const runId = await identityKey("ir", [560, 2]);
  expect(await count("identity_vpass_bindings", `identity_run_id='${runId}'`)).toBe(1);
  const duplicate = await vpass(561);
  await sidecar(1561, 561);
  await sidecar(2561, 561, `vpass-card-v1-${"d".repeat(64)}`);
  expect(await count("trusted_vpass_card_bindings", "financial_artifact_id=561")).toBe(0);
  await identifyParse(db, duplicate, providerIdentity);
  expect((await identitySweep(db, providerIdentity, 40, "vpass")).processedRuns).toBe(0);
  await db
    .prepare("INSERT INTO fetch_run_annotations VALUES(1560,'exclude_from_financial_views')")
    .run();
  expect(await count("trusted_vpass_card_bindings", "financial_artifact_id=560")).toBe(0);
  expect(await count("current_identity_observations", "parse_run_id=560")).toBe(0);
});

function parse(id: number, source = "smbc-bank") {
  return {
    id,
    artifact_id: id,
    source_id: source,
    producer_id: "synthetic-producer",
    fetch_run_id: id,
  };
}
async function seed(
  id: number,
  count = 1,
  source = "smbc-bank",
  success = true,
  rows: (id: number) => D1PreparedStatement[] = () => [],
  dataset = "synthetic",
) {
  await db.batch(seedStatements(id, count, source, success, rows, dataset));
  // A success is published the way the pipeline writer does; the identity
  // views read the publication projection since migration 0026.
  if (success) await publishParse(db, id);
}
/** What `seed` writes before it publishes, in its order. */
function seedStatements(
  id: number,
  count: number,
  source: string,
  success: boolean,
  rows: (id: number) => D1PreparedStatement[],
  dataset: string,
) {
  return [
    prepare("INSERT INTO acquisition_sessions(id,external_session_id) VALUES(?,?)").bind(
      id,
      `synthetic-${id}`,
    ),
    prepare(
      "INSERT INTO fetch_runs(id,source_id,producer_id,acquisition_session_id) VALUES(?,?,?,?)",
    ).bind(id, source, "synthetic-producer", id),
    prepare("INSERT INTO fetch_run_seals VALUES(?)").bind(id),
    prepare("INSERT INTO fetch_run_reports VALUES(?,'terminal','success',0,0)").bind(id),
    prepare("INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset) VALUES(?,?,?,?)").bind(
      id,
      id,
      source,
      dataset,
    ),
    prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'synthetic','1','2026-01-01','pending','[]')",
    ).bind(id, id),
    prepare(
      "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) SELECT ?,?,'synthetic_balance',?,'synthetic:'||value,'{}' FROM json_each(?)",
    ).bind(
      id,
      source === "v-point"
        ? "v-point:member"
        : source === "mizuho-bank"
          ? "mizuho-bank:ordinary:001:1234567"
          : source === "sbi-shinsei-bank"
            ? "sbi-shinsei:synthetic-account"
            : source === "myjcb"
              ? "myjcb:synthetic-connection:j-point:total"
              : "smbc-bank:ordinary-yen",
      source === "v-point" ? "V_POINT" : source === "myjcb" ? "J_POINT" : "JPY",
      JSON.stringify(Array.from({ length: count }, (_, i) => i)),
    ),
    ...rows(id),
    prepare("UPDATE parse_runs SET status=? WHERE id=?").bind(success ? "ok" : "error", id),
  ];
}
async function count(table: string, where = "1=1") {
  return await db.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).first<number>("n");
}

test("identification seals atomically and repeating a parse is a no-op", async () => {
  await seed(100);
  expect(await identifyParse(db, parse(100), otherIdentity)).toBe(1);
  const snapshot = await db.prepare("SELECT * FROM identity_observations").all();
  expect(await identifyParse(db, parse(100), otherIdentity)).toBe(0);
  expect((await db.prepare("SELECT * FROM identity_observations").all()).results).toEqual(
    snapshot.results,
  );
  expect(
    await count(
      "identity_run_seals",
      "identity_run_id IN(SELECT id FROM identity_runs WHERE parse_run_id=100)",
    ),
  ).toBe(1);
});

test("a crash after the first page resumes without publishing partial results or duplicate rows", async () => {
  await seed(101, 101);
  let calls = 0;
  const interrupted: IdentityResolver = (input) => {
    if (++calls === 101) throw new Error("synthetic-interruption");
    return otherIdentity(input);
  };
  await expect(identifyParse(db, parse(101), interrupted)).rejects.toThrow(
    "synthetic-interruption",
  );
  const run = await identityKey("ir", [101, BASE_IDENTITY_POLICY_VERSION]);
  expect(await count("identity_observations", `identity_run_id='${run}'`)).toBe(100);
  expect(await count("current_identity_observations", "parse_run_id=101")).toBe(0);
  expect(await identifyParse(db, parse(101), otherIdentity)).toBe(1);
  expect(await count("identity_observations", `identity_run_id='${run}'`)).toBe(101);
  expect(await count("current_identity_observations", "parse_run_id=101")).toBe(101);
}, 30000);

test("numeric policy ordering publishes version 10 over 3 even if old worker runs later", async () => {
  await seed(102);
  await identifyParse(db, parse(102), otherIdentity, 10);
  await identifyParse(db, parse(102), otherIdentity, 3);
  expect(
    await db
      .prepare("SELECT policy_version FROM current_identity_observations WHERE parse_run_id=102")
      .first<number>("policy_version"),
  ).toBe(10);
  expect(
    await db
      .prepare("SELECT max(policy_version) v FROM current_account_mappings")
      .first<number>("v"),
  ).toBe(10);
});

test("manual mappings are visible for existing observations, preserve historical evidence, and reject stale revision", async () => {
  const original = await db
    .prepare(
      "SELECT m.* FROM current_account_mappings m JOIN current_identity_observations o ON o.source_account_id=m.source_account_id WHERE o.parse_run_id=100 LIMIT 1",
    )
    .first<{ id: string; source_account_id: string; revision: number; account_id: string }>();
  const instrument = await db
    .prepare("SELECT * FROM current_instrument_mappings LIMIT 1")
    .first<{ id: string; identifier_id: string; revision: number }>();
  expect(original).not.toBeNull();
  expect(instrument).not.toBeNull();
  await db.batch([
    db.prepare(
      "INSERT INTO accounts VALUES('manual-account','確認済みテスト口座','deposit','identified')",
    ),
    db.prepare(
      "INSERT INTO instruments VALUES('manual-instrument','money','確認済みテスト通貨','identified')",
    ),
  ]);
  const accountChange = {
    kind: "account" as const,
    referenceId: original!.source_account_id,
    targetId: "manual-account",
    expectedRevision: original!.revision,
    reason: "synthetic evidence correction",
  };
  await reviseIdentity(db, accountChange);
  await reviseIdentity(db, {
    kind: "instrument",
    referenceId: instrument!.identifier_id,
    targetId: "manual-instrument",
    expectedRevision: instrument!.revision,
    reason: "synthetic evidence correction",
  });
  await expect(reviseIdentity(db, accountChange)).rejects.toThrow("identity_revision_conflict");
  expect(
    await db
      .prepare("SELECT account_id FROM effective_identity_observations WHERE parse_run_id=100")
      .first<string>("account_id"),
  ).toBe("manual-account");
  expect(
    await db
      .prepare("SELECT instrument_id FROM effective_identity_instruments LIMIT 1")
      .first<string>("instrument_id"),
  ).toBe("manual-instrument");
  expect(
    await count("identity_observations", `account_mapping_id='${original!.id}'`),
  ).toBeGreaterThan(0);
  await seed(103);
  await identifyParse(db, parse(103), otherIdentity, 11);
  expect(
    await db
      .prepare("SELECT account_id FROM current_account_mappings WHERE source_account_id=?")
      .bind(original!.source_account_id)
      .first<string>("account_id"),
  ).toBe("manual-account");
});

test("all identity rows reject UPDATE DELETE and INSERT OR REPLACE", async () => {
  for (const table of [
    "source_accounts",
    "accounts",
    "account_mappings",
    "instruments",
    "instrument_identifiers",
    "instrument_mappings",
    "identity_runs",
    "identity_observations",
    "identity_instrument_uses",
    "identity_run_seals",
  ]) {
    const column =
      table === "identity_instrument_uses"
        ? "identity_observation_id"
        : table === "identity_run_seals"
          ? "identity_run_id"
          : "id";
    await expect(db.prepare(`UPDATE ${table} SET ${column}=${column}`).run()).rejects.toThrow();
    await expect(db.prepare(`DELETE FROM ${table}`).run()).rejects.toThrow();
    await expect(
      db.prepare(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table} LIMIT 1`).run(),
    ).rejects.toThrow();
  }
});

test("seal checks completeness; wrong observation and mapping provenance are rejected", async () => {
  await seed(104, 2);
  const run = await identityKey("ir", [104, 1]);
  await db.prepare("INSERT INTO identity_runs VALUES(?,104,1,'synthetic')").bind(run).run();
  await expect(
    db.prepare("INSERT INTO identity_run_seals VALUES(?,0,'synthetic')").bind(run).run(),
  ).rejects.toThrow();
  const mapping = await db
    .prepare("SELECT id,source_account_id FROM current_account_mappings LIMIT 1")
    .first<{ id: string; source_account_id: string }>();
  const foreignObservation = await db
    .prepare("SELECT id FROM balance_observations WHERE parse_run_id=100")
    .first<number>("id");
  await expect(
    db
      .prepare("INSERT INTO identity_observations VALUES('bad-observation',?,'balance',?,?,?,'[]')")
      .bind(run, foreignObservation, mapping!.source_account_id, mapping!.id)
      .run(),
  ).rejects.toThrow();
  await db
    .prepare(
      "INSERT INTO source_accounts VALUES('different-reference','v-point','synthetic-producer','[\"synthetic\"]')",
    )
    .run();
  const ownObservation = await db
    .prepare("SELECT id FROM balance_observations WHERE parse_run_id=104 LIMIT 1")
    .first<number>("id");
  await expect(
    db
      .prepare(
        "INSERT INTO identity_observations VALUES('bad-mapping',?,'balance',?,'different-reference',?,'[]')",
      )
      .bind(run, ownObservation, mapping!.id)
      .run(),
  ).rejects.toThrow();
  expect(await identifyParse(db, parse(104), otherIdentity)).toBe(2);
});

test("caller-supplied source or producer cannot falsify parse provenance", async () => {
  await seed(105);
  await expect(
    identifyParse(db, { ...parse(105), source_id: "v-point" }, otherIdentity),
  ).rejects.toThrow();
  await expect(
    identifyParse(db, { ...parse(105), producer_id: "other-producer" }, otherIdentity),
  ).rejects.toThrow();
  await expect(
    identifyParse(db, { ...parse(105), artifact_id: 100 }, otherIdentity),
  ).rejects.toThrow();
  await expect(
    identifyParse(db, { ...parse(105), fetch_run_id: 100 }, otherIdentity),
  ).rejects.toThrow();
  expect(await count("current_identity_observations", "parse_run_id=105")).toBe(0);
});

test("sweep honors source bounds, skips errors, and publishes empty successful parses", async () => {
  await seed(106, 0, "v-point");
  await seed(107, 1, "v-point", false);
  const result = await identitySweep(db, otherIdentity, 8, "v-point");
  expect(result).toEqual({ processedRuns: 1, identifiedRuns: 1, identifiedObservations: 0 });
  expect(await count("identity_runs", "parse_run_id=107")).toBe(0);
  await expect(identitySweep(db, otherIdentity, 0)).rejects.toThrow("identity_batch_invalid");
  await expect(identifyParse(db, parse(100), otherIdentity, 0)).rejects.toThrow(
    "identity_version_invalid",
  );
});

test("Mizuho parses sealed under policy 1 are re-identified append-only at policy 2", async () => {
  await seed(120, 2, "mizuho-bank");
  // What the policy-1 build recorded: no `mizuho-bank` rule in the resolver.
  const unrecognized: IdentityResolver = (input) => {
    const plan = providerIdentity(input);
    Object.assign(plan.account, {
      label: "未識別の取得元口座",
      role: "source-account",
      status: "unresolved",
      reason: "unrecognized-source-account",
    });
    return plan;
  };
  expect(await identifyParse(db, parse(120, "mizuho-bank"), unrecognized, 1)).toBe(2);
  const v1 = await identityKey("ir", [120, 1]);
  const recorded = await db
    .prepare("SELECT * FROM identity_observations WHERE identity_run_id=? ORDER BY observation_id")
    .bind(v1)
    .all();
  // The sealed policy-1 run no longer satisfies the required policy.
  expect(await identitySweep(db, providerIdentity, 8, "mizuho-bank")).toEqual({
    processedRuns: 1,
    identifiedRuns: 1,
    identifiedObservations: 2,
  });
  expect(await identitySweep(db, providerIdentity, 8, "mizuho-bank")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  const v2 = await identityKey("ir", [120, 2]);
  expect(
    await db
      .prepare(
        "SELECT policy_family,policy_release FROM identity_run_policies WHERE identity_run_id=?",
      )
      .bind(v2)
      .first<{ policy_family: string; policy_release: string }>(),
  ).toEqual({ policy_family: "identity-default", policy_release: "identity-default-v2" });
  // The policy-1 rows stay exactly as recorded; only the newer run is current.
  expect(
    (
      await db
        .prepare(
          "SELECT * FROM identity_observations WHERE identity_run_id=? ORDER BY observation_id",
        )
        .bind(v1)
        .all()
    ).results,
  ).toEqual(recorded.results);
  expect(
    await db
      .prepare(
        "SELECT count(*) n,count(DISTINCT observation_id) d,min(policy_version) v FROM current_identity_observations WHERE parse_run_id=120",
      )
      .first<{ n: number; d: number; v: number }>(),
  ).toEqual({ n: 2, d: 2, v: 2 });
  const accounts = await db
    .prepare(
      `SELECT m.label,m.status,m.reason,m.policy_version FROM current_account_mappings m
       JOIN source_accounts a ON a.id=m.source_account_id WHERE a.source_id='mizuho-bank'`,
    )
    .all();
  expect(accounts.results).toEqual([
    {
      label: "みずほ銀行 普通預金",
      status: "provider-local",
      reason: "provider-branch-and-account",
      policy_version: 2,
    },
  ]);
});

test("SBI Shinsei parses sealed under policy 1 are re-identified append-only at policy 2", async () => {
  // Synthetic rows shaped like the parsers' (ADR 0076): one account balance,
  // two rate cells of the exchange-rate board and the stage category.
  await seed(130, 1, "sbi-shinsei-bank", true, (id) => [
    db
      .prepare(
        "INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,currency,raw_locator,extra_json) SELECT ?,'sbi-shinsei:fx-board','USD',value,'JPY','synthetic:'||value,'{}' FROM json_each(?)",
      )
      .bind(id, JSON.stringify(["bank_buy_rate", "bank_sell_rate"])),
    db
      .prepare(
        "INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,currency,raw_locator,extra_json) VALUES(?,'sbi-shinsei:customer','customerCategory','provider_customer_category','XXX','synthetic:stage','{}')",
      )
      .bind(id),
  ]);
  // A real policy-1 run: the resolver applies the rule the run's version names.
  expect(await identifyParse(db, parse(130, "sbi-shinsei-bank"), providerIdentity, 1)).toBe(4);
  const v1 = await identityKey("ir", [130, 1]);
  const v2 = await identityKey("ir", [130, 2]);
  const rows = (run: string) =>
    db
      .prepare(
        "SELECT kind,observation_id,source_account_id,account_mapping_id,issues_json FROM identity_observations WHERE identity_run_id=? ORDER BY kind,observation_id",
      )
      .bind(run)
      .all<{ kind: string; observation_id: number; source_account_id: string }>();
  const mappings = () =>
    db
      .prepare(
        `SELECT json_extract(a.reference_json,'$[0]') reference,m.revision,m.label,m.status,m.reason,m.policy_version
         FROM account_mappings m JOIN source_accounts a ON a.id=m.source_account_id
         WHERE a.source_id='sbi-shinsei-bank' ORDER BY reference,m.revision`,
      )
      .all();
  const recorded = await rows(v1);
  const recordedMappings = (await mappings()).results;
  const deposit = {
    label: "SBI新生銀行 預金口座",
    status: "provider-local",
    reason: "provider-account-reference-with-native-unit",
  };
  expect(recordedMappings).toEqual([
    { reference: "sbi-shinsei:customer", revision: 1, ...deposit, policy_version: 1 },
    { reference: "sbi-shinsei:fx-board", revision: 1, ...deposit, policy_version: 1 },
    { reference: "sbi-shinsei:synthetic-account", revision: 1, ...deposit, policy_version: 1 },
  ]);
  // The sealed policy-1 run no longer satisfies the required policy.
  expect(await identitySweep(db, providerIdentity, 8, "sbi-shinsei-bank")).toEqual({
    processedRuns: 1,
    identifiedRuns: 1,
    identifiedObservations: 4,
  });
  expect(await identitySweep(db, providerIdentity, 8, "sbi-shinsei-bank")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  expect(
    await db
      .prepare(
        "SELECT policy_family,policy_release,dependency_set_json FROM identity_run_policies WHERE identity_run_id=?",
      )
      .bind(v2)
      .first(),
  ).toEqual({
    policy_family: "identity-default",
    policy_release: "identity-default-v2",
    dependency_set_json: "[]",
  });
  // Policy-1 rows and mapping revisions stay exactly as recorded.
  expect((await rows(v1)).results).toEqual(recorded.results);
  const after = (await mappings()).results;
  expect(after.filter((m) => (m as { revision: number }).revision === 1)).toEqual(recordedMappings);
  // Every observation keeps its source account: no second subject, so the
  // correction is a revision, and the account reference's digest is unchanged.
  expect(
    (await rows(v2)).results.map((r) => [r.kind, r.observation_id, r.source_account_id]),
  ).toEqual(recorded.results.map((r) => [r.kind, r.observation_id, r.source_account_id]));
  expect(
    await db
      .prepare("SELECT count(*) n FROM source_accounts WHERE source_id='sbi-shinsei-bank'")
      .first<number>("n"),
  ).toBe(3);
  expect(
    await db
      .prepare(
        "SELECT count(*) n,count(DISTINCT observation_id||kind) d,min(policy_version) v FROM current_identity_observations WHERE parse_run_id=130",
      )
      .first(),
  ).toEqual({ n: 4, d: 4, v: 2 });
  expect(after.filter((m) => (m as { revision: number }).revision === 2)).toEqual([
    {
      reference: "sbi-shinsei:customer",
      revision: 2,
      label: "SBI新生銀行 お客さまステージ",
      status: "aggregate",
      reason: "provider-customer-stage-not-an-account",
      policy_version: 2,
    },
    {
      reference: "sbi-shinsei:fx-board",
      revision: 2,
      label: "SBI新生銀行 外貨為替レート",
      status: "aggregate",
      reason: "provider-fx-board-quotes-not-an-account",
      policy_version: 2,
    },
    { reference: "sbi-shinsei:synthetic-account", revision: 2, ...deposit, policy_version: 2 },
  ]);
  // Account entities are append-only: the policy-1 entity keeps the role it
  // was written with; the classification lives on the policy-2 revision.
  expect(
    (
      await db
        .prepare(
          `SELECT DISTINCT e.role,e.status FROM accounts e JOIN current_account_mappings m ON m.account_id=e.id
           JOIN source_accounts a ON a.id=m.source_account_id WHERE a.source_id='sbi-shinsei-bank'`,
        )
        .all()
    ).results,
  ).toEqual([{ role: "deposit", status: "provider-local" }]);
});

test("MyJCB J-POINT parses are re-identified at policy 2; statement parses stay at policy 1", async () => {
  // A J-POINT capture with the total, and a statement capture with the root.
  await seed(140, 1, "myjcb", true, () => [], "jpoint-balance");
  await seed(141, 0, "myjcb", true, (id) => [
    db
      .prepare(
        "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,'myjcb:synthetic-connection:root','synthetic_statement','JPY','synthetic:root','{}')",
      )
      .bind(id),
  ]);
  // What the policy-1 build recorded: no J-POINT rule in the resolver.
  const unrecognized: IdentityResolver = (input) => {
    const plan = providerIdentity(input);
    if (input.sourceAccount.endsWith(":j-point:total"))
      Object.assign(plan.account, {
        label: "MyJCB請求口座",
        role: "source-account",
        status: "unresolved",
        reason: "unrecognized-source-account",
      });
    return plan;
  };
  expect(await identifyParse(db, parse(140, "myjcb"), unrecognized, 1)).toBe(1);
  // A statement parse identified under the standard request is sealed at the
  // base policy, as before this module existed.
  expect(await identifyParse(db, parse(141, "myjcb"), providerIdentity)).toBe(1);
  const mappings = () =>
    db
      .prepare(
        `SELECT json_extract(a.reference_json,'$[0]') reference,m.id,m.revision,m.label,m.status,m.reason,m.policy_version
         FROM account_mappings m JOIN source_accounts a ON a.id=m.source_account_id
         WHERE a.source_id='myjcb' ORDER BY reference,m.revision`,
      )
      .all<{ reference: string; revision: number; [column: string]: unknown }>();
  const recorded = (await mappings()).results;
  expect(recorded.map((m) => [m.reference, m.revision])).toEqual([
    ["myjcb:synthetic-connection:j-point:total", 1],
    ["myjcb:synthetic-connection:root", 1],
  ]);
  // Only the J-POINT parse is a candidate again.
  expect(await identitySweep(db, providerIdentity, 8, "myjcb")).toEqual({
    processedRuns: 1,
    identifiedRuns: 1,
    identifiedObservations: 1,
  });
  expect(await identitySweep(db, providerIdentity, 8, "myjcb")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  const after = (await mappings()).results;
  // Policy-1 revisions stay as recorded. The statement root gains no revision,
  // so its mapping id, which card-settlement ownership evidence cites, is the
  // same; only the J-POINT total gains a policy-2 revision.
  expect(after.filter((m) => m.revision === 1)).toEqual(recorded);
  expect(after.filter((m) => m.revision === 2).map(({ id: _id, ...mapping }) => mapping)).toEqual([
    {
      reference: "myjcb:synthetic-connection:j-point:total",
      revision: 2,
      label: "MyJCB J-POINT",
      status: "provider-local",
      reason: "provider-connection-jpoint-total",
      policy_version: 2,
    },
  ]);
  // No second subject: the two references are still the only source accounts.
  expect(
    await db
      .prepare("SELECT count(*) n FROM source_accounts WHERE source_id='myjcb'")
      .first<number>("n"),
  ).toBe(2);
  expect(
    (
      await db
        .prepare(
          "SELECT parse_run_id,min(policy_version) v FROM current_identity_observations WHERE parse_run_id IN (140,141) GROUP BY parse_run_id ORDER BY parse_run_id",
        )
        .all()
    ).results,
  ).toEqual([
    { parse_run_id: 140, v: 2 },
    { parse_run_id: 141, v: 1 },
  ]);
});

test("SMBC AUD balance parses are re-identified at policy 2; yen and AUD history parses stay at policy 1", async () => {
  const aud = (id: number) => [
    db
      .prepare(
        "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,'smbc-bank:ordinary-foreign-aud','account_balance','AUD','json:$.amount','{}')",
      )
      .bind(id),
  ];
  // An AUD balance capture, a yen capture and an explicit-empty AUD history
  // capture (the history parser publishes no observation).
  await seed(170, 0, "smbc-bank", true, aud, "foreign-ordinary-aud-balance");
  await seed(171, 1, "smbc-bank", true, () => [], "balance-normalized");
  await seed(172, 0, "smbc-bank", true, () => [], "foreign-ordinary-aud-history");
  // What the policy-1 build recorded. The rule reads the run's version, so
  // the shipped resolver at version 1 reproduces it: the AUD reference
  // unresolved under the source's yen fallback label.
  for (const [id, observations] of [
    [170, 1],
    [171, 1],
    [172, 0],
  ] as const)
    expect(await identifyParse(db, parse(id), resolveIdentity, 1)).toBe(observations);
  const accountMappings = () =>
    db
      .prepare(
        `SELECT json_extract(a.reference_json,'$[0]') reference,m.id,m.revision,m.account_id,m.label,m.status,m.reason,m.policy_version
         FROM account_mappings m JOIN source_accounts a ON a.id=m.source_account_id
         WHERE a.source_id='smbc-bank' AND a.producer_id='synthetic-producer' ORDER BY reference,m.revision`,
      )
      .all<{ reference: string; revision: number; [column: string]: unknown }>();
  const audUnit = () =>
    db
      .prepare(
        `SELECT m.id,m.revision,m.instrument_id,m.label,m.status,m.reason,m.policy_version FROM instrument_mappings m
         JOIN instrument_identifiers d ON d.id=m.identifier_id
         WHERE d.namespace='iso4217' AND d.scope='global' AND d.value='AUD' ORDER BY m.revision`,
      )
      .all<{ revision: number; [column: string]: unknown }>();
  const recorded = (await accountMappings()).results;
  const audRecorded = recorded.filter((m) => m.reference === "smbc-bank:ordinary-foreign-aud");
  expect(audRecorded.map(({ id: _id, account_id: _account, ...mapping }) => mapping)).toEqual([
    {
      reference: "smbc-bank:ordinary-foreign-aud",
      revision: 1,
      label: "三井住友銀行 円普通預金",
      status: "unresolved",
      reason: "unrecognized-source-account",
      policy_version: 1,
    },
  ]);
  const unitRecorded = (await audUnit()).results;
  expect(unitRecorded.map((m) => [m.revision, m.policy_version])).toEqual([[1, 1]]);
  // Only the AUD balance parse is a candidate again. Earlier tests may leave
  // other SMBC parses pending, so drain the source and read the runs.
  for (let pass = 0; pass < 10; pass++)
    if ((await identitySweep(db, resolveIdentity, 8, "smbc-bank")).processedRuns === 0) break;
  expect(await identitySweep(db, resolveIdentity, 8, "smbc-bank")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  expect(
    (
      await db
        .prepare(
          `SELECT r.parse_run_id,group_concat(r.policy_version) versions FROM identity_runs r
           JOIN identity_run_seals s ON s.identity_run_id=r.id
           WHERE r.parse_run_id IN (170,171,172) GROUP BY r.parse_run_id ORDER BY r.parse_run_id`,
        )
        .all()
    ).results,
  ).toEqual([
    { parse_run_id: 170, versions: "1,2" },
    { parse_run_id: 171, versions: "1" },
    { parse_run_id: 172, versions: "1" },
  ]);
  const after = (await accountMappings()).results;
  // Append-only: every earlier revision stays as recorded, the yen account's
  // included, and the yen account gains none, so its mapping id (which
  // card-settlement ownership evidence cites) is unchanged. Only the AUD
  // reference gains a policy-2 revision, on the same account entity.
  for (const mapping of recorded) expect(after).toContainEqual(mapping);
  expect(after.filter((m) => m.reference === "smbc-bank:ordinary-yen")).toEqual(
    recorded.filter((m) => m.reference === "smbc-bank:ordinary-yen"),
  );
  const added = after.filter((m) => !recorded.some((r) => r.id === m.id));
  expect(added.map(({ id: _id, ...mapping }) => mapping)).toEqual([
    {
      reference: "smbc-bank:ordinary-foreign-aud",
      revision: 2,
      account_id: audRecorded[0]!.account_id,
      label: "三井住友銀行 外貨普通預金（AUD）",
      status: "provider-local",
      reason: "collector-single-foreign-ordinary-aud-scope",
      policy_version: 2,
    },
  ]);
  // The entity keeps the first run's placeholder role and status (the ADR 0012
  // limit), and each rule revision records its own plan's role (migration
  // 0117), so the current mapping says `deposit` (#1599).
  const audAccount = audRecorded[0]!.account_id as string;
  expect(
    await db.prepare("SELECT role,status FROM accounts WHERE id=?").bind(audAccount).first(),
  ).toEqual({ role: "source-account", status: "unresolved" });
  expect(
    (
      await db
        .prepare(
          `SELECT m.revision,r.role FROM account_mappings m
           LEFT JOIN account_mapping_roles r ON r.account_mapping_id=m.id
           WHERE m.account_id=? ORDER BY m.revision`,
        )
        .bind(audAccount)
        .all()
    ).results,
  ).toEqual([
    { revision: 1, role: "source-account" },
    { revision: 2, role: "deposit" },
  ]);
  // No second subject: the AUD reference is still one source account.
  expect(
    await count(
      "source_accounts",
      "source_id='smbc-bank' AND json_extract(reference_json,'$[0]')='smbc-bank:ordinary-foreign-aud'",
    ),
  ).toBe(1);
  // The AUD currency identifier, which no other policy-2 run here revised,
  // gains one policy-2 rule revision equal to the policy-1 one except for its
  // id, revision and version.
  const unitAfter = (await audUnit()).results;
  expect(unitAfter[0]).toEqual(unitRecorded[0]!);
  const { id: _unitId, ...unit } = unitRecorded[0]!;
  expect(unitAfter.map(({ id: _id, ...mapping }) => mapping)).toEqual([
    unit,
    { ...unit, revision: 2, policy_version: 2 },
  ]);
  // The current views select the newer sealed run for the AUD parse only.
  expect(
    (
      await db
        .prepare(
          "SELECT parse_run_id,min(policy_version) v FROM current_identity_observations WHERE parse_run_id IN (170,171) GROUP BY parse_run_id ORDER BY parse_run_id",
        )
        .all()
    ).results,
  ).toEqual([
    { parse_run_id: 170, v: 2 },
    { parse_run_id: 171, v: 1 },
  ]);
});

test("a rule revision written before migration 0117 gains its role only when a run at its version plans exactly it", async () => {
  // Two references whose current rule revision (version 7) predates the role
  // table: one equal to what the synthetic policy plans, one with another
  // reason. Rows as a pre-0117 build wrote them, with no role row.
  const references = ["smbc-bank:synthetic-role-same", "smbc-bank:synthetic-role-other"];
  const written: string[] = [];
  for (const [index, reference] of references.entries()) {
    const ref = await identityKey("sa", ["smbc-bank", "synthetic-producer", [reference]]);
    const entity = await identityKey("account", [ref]);
    const mapping = `am-synthetic-role-${String(index)}`;
    written.push(mapping);
    await db.batch([
      db
        .prepare("INSERT INTO source_accounts VALUES(?,'smbc-bank','synthetic-producer',?)")
        .bind(ref, JSON.stringify([reference])),
      db
        .prepare("INSERT INTO accounts VALUES(?,'Synthetic account','source-account','unresolved')")
        .bind(entity),
      db
        .prepare(
          "INSERT INTO account_mappings VALUES(?,?,1,?,'rule',?,7,'2026-01-01T00:00:00.000Z','Synthetic account','provider-local')",
        )
        .bind(
          mapping,
          ref,
          entity,
          index === 0 ? "synthetic-test-policy" : "synthetic-other-reason",
        ),
    ]);
  }
  const balances = (id: number) =>
    references.map((reference) =>
      db
        .prepare(
          "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,?,'synthetic_balance','JPY','synthetic:role','{}')",
        )
        .bind(id, reference),
    );
  await seed(7180, 0, "smbc-bank", true, balances);
  // An older version's run records nothing on a newer revision.
  expect(await identifyParse(db, parse(7180), otherIdentity, 6)).toBe(2);
  const roles = async () =>
    (
      await db
        .prepare(
          `SELECT m.id,m.revision,r.role FROM account_mappings m
           LEFT JOIN account_mapping_roles r ON r.account_mapping_id=m.id
           WHERE m.id IN (?,?) ORDER BY m.id`,
        )
        .bind(...written)
        .all()
    ).results;
  expect(await roles()).toEqual([
    { id: written[0], revision: 1, role: null },
    { id: written[1], revision: 1, role: null },
  ]);
  // A run at version 7 appends no revision (a current rule revision at 7
  // exists) and records the role on the one revision it plans exactly.
  expect(await identifyParse(db, parse(7180), otherIdentity, 7)).toBe(2);
  expect(await roles()).toEqual([
    { id: written[0], revision: 1, role: "deposit" },
    { id: written[1], revision: 1, role: null },
  ]);
  expect(
    await count(
      "account_mappings",
      `source_account_id IN (SELECT source_account_id FROM account_mappings WHERE id IN ('${written.join("','")}'))`,
    ),
  ).toBe(2);
  // Recorded once: the role table is append-only and a run again adds nothing.
  await seed(7181, 0, "smbc-bank", true, balances);
  expect(await identifyParse(db, parse(7181), otherIdentity, 7)).toBe(2);
  expect(await roles()).toEqual([
    { id: written[0], revision: 1, role: "deposit" },
    { id: written[1], revision: 1, role: null },
  ]);
  await expect(
    db
      .prepare("UPDATE account_mapping_roles SET role='other' WHERE account_mapping_id=?")
      .bind(written[0])
      .run(),
  ).rejects.toThrow("identity is append-only");
  // Only an existing rule revision takes a recorded role.
  await expect(
    db.prepare("INSERT INTO account_mapping_roles VALUES('am-missing','deposit')").run(),
  ).rejects.toThrow("account_mapping_role_invalid");
});

test("SBI foreign positions parses are re-identified at the newest policy; a scopeless code no longer merges", async () => {
  // Policy 2's rule (ADR 0113); the sweep now runs these parses at policy 3
  // (ADR 0117), which keeps that rule.
  await db.prepare("INSERT OR IGNORE INTO sources VALUES('sbi-securities','synthetic')").run();
  // Two foreign positions captures, each with a different synthetic security
  // that states the same code and neither a country nor a RIC.
  const position = (name: string) => (id: number) => [
    db
      .prepare(
        "INSERT INTO position_observations(parse_run_id,source_account,security_code,security_name,quantity_text,quantity_scale,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign','SYNX',?,'1',0,'USD','synthetic:position',?)",
      )
      .bind(
        id,
        name,
        JSON.stringify({
          specificAccountCode: "SPECIFIC",
          securities: { securitiesCode: "SYNX", securitiesName: name },
        }),
      ),
  ];
  await seed(160, 0, "sbi-securities", true, position("Synthetic one"), "foreign-cash-positions");
  await seed(161, 0, "sbi-securities", true, position("Synthetic two"), "foreign-cash-positions");
  // A domestic positions capture: its code is always scoped JP.
  await seed(
    162,
    0,
    "sbi-securities",
    true,
    (id) => [
      db
        .prepare(
          "INSERT INTO position_observations(parse_run_id,source_account,security_code,market,quantity_text,quantity_scale,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:domestic:deposit-type=0','1234','XTKS','1',0,'JPY','synthetic:position','{}')",
        )
        .bind(id),
    ],
    "domestic-cash-positions",
  );
  for (const id of [160, 161, 162])
    expect(await identifyParse(db, parse(id, "sbi-securities"), resolveIdentity, 1)).toBe(1);
  const securities = () =>
    db
      .prepare(
        `SELECT o.parse_run_id,o.policy_version,d.namespace,d.scope,d.value,m.status,m.reason
         FROM current_identity_observations o
         JOIN identity_instrument_uses u ON u.identity_observation_id=o.id AND u.role='security'
         JOIN instrument_identifiers d ON d.id=u.identifier_id
         JOIN instrument_mappings m ON m.id=u.instrument_mapping_id
         WHERE o.parse_run_id IN (160,161,162) ORDER BY o.parse_run_id`,
      )
      .all();
  const unknownCountry = {
    namespace: "sbi-security-code",
    scope: "unknown-country",
    value: "SYNX",
    status: "provider-local",
    reason: "provider-code-without-global-crosswalk",
  };
  const domestic = {
    parse_run_id: 162,
    policy_version: 1,
    namespace: "mic-symbol",
    scope: "XTKS",
    value: "1234",
    status: "provider-local",
    reason: "provider-reported-listing",
  };
  // What policy 1 recorded: both securities on one placeholder identifier.
  expect((await securities()).results).toEqual([
    { parse_run_id: 160, policy_version: 1, ...unknownCountry },
    { parse_run_id: 161, policy_version: 1, ...unknownCountry },
    domestic,
  ]);
  const placeholder = await count("instrument_identifiers", "scope='unknown-country'");
  expect(placeholder).toBe(1);
  const mappingsBefore = (await db.prepare("SELECT * FROM instrument_mappings ORDER BY id").all())
    .results;
  // Only the two positions parses are candidates again.
  expect(await identitySweep(db, resolveIdentity, 8, "sbi-securities")).toEqual({
    processedRuns: 2,
    identifiedRuns: 2,
    identifiedObservations: 2,
  });
  expect(await identitySweep(db, resolveIdentity, 8, "sbi-securities")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  // From policy 2: each security is unresolved on an identifier scoped to its
  // own capture; the domestic parse keeps its policy-1 run.
  const unresolved = (id: number) => ({
    parse_run_id: id,
    policy_version: 3,
    namespace: "sbi-security-code",
    scope: `fetch-run:${id}`,
    value: "SYNX",
    status: "unresolved",
    reason: "missing-security-scope",
  });
  expect((await securities()).results).toEqual([unresolved(160), unresolved(161), domestic]);
  // Append-only: the placeholder identifier and every earlier mapping revision
  // stay as recorded; the policy-1 runs still name them.
  expect(await count("instrument_identifiers", "scope='unknown-country'")).toBe(placeholder);
  const mappingsAfter = (await db.prepare("SELECT * FROM instrument_mappings ORDER BY id").all())
    .results;
  for (const mapping of mappingsBefore) expect(mappingsAfter).toContainEqual(mapping);
  expect(
    await count(
      "identity_runs",
      "parse_run_id IN (160,161) AND policy_version=1 AND id IN (SELECT identity_run_id FROM identity_run_seals)",
    ),
  ).toBe(2);
  // The domestic listing gained no revision.
  expect(
    await count(
      "instrument_mappings",
      "identifier_id IN (SELECT id FROM instrument_identifiers WHERE namespace='mic-symbol' AND value='1234') AND policy_version>1",
    ),
  ).toBe(0);
});

test("re-identifying observed-shape positions and trade parses revises unchanged identities with new mapping ids (ADR 0113, ADR 0117)", async () => {
  // Every observed capture states a country, a RIC and its custody code, so
  // policy 3 plans it exactly as policy 1 did. The re-identification still
  // appends a policy-3 rule revision, with a new id, for each source account
  // and identifier the parses use whose current mapping is the rule's
  // policy-1 one. A manual mapping is not revised. Each parse's sealed
  // policy-1 run keeps citing the revision it recorded, while the current
  // mapping of that identifier becomes the policy-3 one.
  const element = (code: string, ric: string) => ({
    specificAccountCode: "OBSERVED",
    countryCode: "US",
    securities: {
      securitiesCode: code,
      securitiesName: `Synthetic ${code}`,
      countryCode: "US",
      ric,
    },
  });
  await seed(
    163,
    0,
    "sbi-securities",
    true,
    (id) =>
      [
        ["SYNO", "SYNO.O"],
        ["SYNP", "SYNP.O"],
      ].map(([code, ric]) =>
        db
          .prepare(
            "INSERT INTO position_observations(parse_run_id,source_account,security_code,quantity_text,quantity_scale,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign',?,'1',0,'USD','synthetic:position',?)",
          )
          .bind(id, code, JSON.stringify(element(code!, ric!))),
      ),
    "foreign-cash-positions",
  );
  // A trade of the same security: trades are re-identified at policy 3 too.
  await seed(
    164,
    0,
    "sbi-securities",
    true,
    (id) => [
      db
        .prepare(
          "INSERT INTO transaction_observations(parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign','USD','synthetic:trade',?)",
        )
        .bind(
          id,
          JSON.stringify({
            ...element("SYNO", "SYNO.O"),
            tradeCurrencyCode: "USD",
            settlementCurrencyCode: "USD",
          }),
        ),
    ],
    "foreign-trade-records",
  );
  expect(await identifyParse(db, parse(163, "sbi-securities"), resolveIdentity, 1)).toBe(2);
  expect(await identifyParse(db, parse(164, "sbi-securities"), resolveIdentity, 1)).toBe(1);
  const ricId = (value: string) => identityKey("ii", ["ric", "", value]);
  const tradedId = await ricId("SYNO.O");
  const decidedId = await ricId("SYNP.O");
  // A person maps the second security's identifier: a protected manual revision.
  const decided = await db
    .prepare("SELECT * FROM current_instrument_mappings WHERE identifier_id=?")
    .bind(decidedId)
    .first<{ instrument_id: string; revision: number }>();
  await reviseIdentity(db, {
    kind: "instrument",
    referenceId: decidedId,
    targetId: decided!.instrument_id,
    expectedRevision: decided!.revision,
    reason: "synthetic manual decision",
  });
  const sourceAccount = await db
    .prepare(
      "SELECT DISTINCT source_account_id id FROM current_identity_observations WHERE parse_run_id=163",
    )
    .first<string>("id");
  type MappingRevision = {
    id: string;
    revision: number;
    policy_version: number | null;
    [column: string]: unknown;
  };
  const instrumentRevisions = (identifier: string) =>
    db
      .prepare(
        "SELECT id,revision,instrument_id,method,reason,label,status,policy_version FROM instrument_mappings WHERE identifier_id=? ORDER BY revision",
      )
      .bind(identifier)
      .all<MappingRevision>();
  const accountRevisions = () =>
    db
      .prepare(
        "SELECT id,revision,account_id,method,reason,label,status,policy_version FROM account_mappings WHERE source_account_id=? ORDER BY revision",
      )
      .bind(sourceAccount)
      .all<MappingRevision>();
  const tradedBefore = (await instrumentRevisions(tradedId)).results;
  const decidedBefore = (await instrumentRevisions(decidedId)).results;
  const accountBefore = (await accountRevisions()).results;
  expect(tradedBefore).toHaveLength(1);
  expect(accountBefore).toHaveLength(1);

  // Both parses are candidates again.
  expect(await identitySweep(db, resolveIdentity, 8, "sbi-securities")).toEqual({
    processedRuns: 2,
    identifiedRuns: 2,
    identifiedObservations: 3,
  });
  const revised = (before: MappingRevision[], after: MappingRevision[]) => {
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    const { id: oldId, revision: _r1, policy_version: v1, ...was } = before.at(-1)!;
    const { id: newId, revision: _r2, policy_version: v2, ...now } = after.at(-1)!;
    // Equal except for its id, revision and policy version.
    expect(now).toEqual(was);
    expect([v1, v2]).toEqual([1, 3]);
    expect(newId).not.toBe(oldId);
    return newId;
  };
  const tradedNow = revised(tradedBefore, (await instrumentRevisions(tradedId)).results);
  revised(accountBefore, (await accountRevisions()).results);
  // The manual decision is untouched.
  expect((await instrumentRevisions(decidedId)).results).toEqual(decidedBefore);
  // The trade parse's sealed policy-1 run keeps citing the first revision;
  // its current policy-3 run, and the identifier's current mapping, which a
  // pinned plan expects, moved on.
  const cited = (current: boolean) =>
    db
      .prepare(
        current
          ? "SELECT DISTINCT u.instrument_mapping_id id FROM current_identity_observations o JOIN identity_instrument_uses u ON u.identity_observation_id=o.id WHERE o.parse_run_id=164 AND u.identifier_id=?"
          : "SELECT DISTINCT u.instrument_mapping_id id FROM identity_runs r JOIN identity_observations o ON o.identity_run_id=r.id JOIN identity_instrument_uses u ON u.identity_observation_id=o.id WHERE r.parse_run_id=164 AND r.policy_version=1 AND u.identifier_id=?",
      )
      .bind(tradedId)
      .first<string>("id");
  expect(await cited(false)).toBe(tradedBefore[0]!.id);
  expect(await cited(true)).toBe(tradedNow);
  expect(
    await db
      .prepare("SELECT id FROM current_instrument_mappings WHERE identifier_id=?")
      .bind(tradedId)
      .first<string>("id"),
  ).toBe(tradedNow);
});

test("SBI foreign rows with no account discriminator leave the cash ledger's account at policy 3; history keeps its key (ADR 0117)", async () => {
  await db.prepare("INSERT OR IGNORE INTO sources VALUES('sbi-securities','synthetic')").run();
  const insert = (sql: string, extra: unknown) => (id: number) => [
    db.prepare(sql).bind(id, JSON.stringify(extra)),
  ];
  // The foreign cash history: its schema states no discriminator.
  await seed(
    180,
    0,
    "sbi-securities",
    true,
    insert(
      "INSERT INTO transaction_observations(parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign','USD','synthetic:history',?)",
      {
        valueDate: "2099-01-01",
        tradeType: "synthetic",
        _kogane: { identityOrigin: "row-occurrence" },
      },
    ),
    "foreign-cash-history",
  );
  // A trade stating the field empty, as the trade parser accepts.
  await seed(
    181,
    0,
    "sbi-securities",
    true,
    insert(
      "INSERT INTO transaction_observations(parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign','USD','synthetic:trade',?)",
      {
        specificAccountCode: "",
        tradeCurrencyCode: "USD",
        settlementCurrencyCode: "USD",
        securities: { securitiesCode: "SYNQ", countryCode: "US", ric: "SYNQ.O" },
      },
    ),
    "foreign-trade-records",
  );
  // A position and a cash balance not stating theirs, as those parsers accept.
  await seed(
    182,
    0,
    "sbi-securities",
    true,
    insert(
      "INSERT INTO position_observations(parse_run_id,source_account,security_code,quantity_text,quantity_scale,currency,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign','SYNQ','1',0,'USD','synthetic:position',?)",
      { countryCode: "US", securities: { securitiesCode: "SYNQ", ric: "SYNQ.O" } },
    ),
    "foreign-cash-positions",
  );
  await seed(
    183,
    0,
    "sbi-securities",
    true,
    insert(
      "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,'sbi-securities:foreign','synthetic_balance','USD','synthetic:balance',?)",
      { account: {}, currencyEntry: { currencyCode: "USD" }, row: {} },
    ),
    "foreign-cash-balances",
  );
  for (const id of [180, 181, 182, 183])
    expect(await identifyParse(db, parse(id, "sbi-securities"), resolveIdentity, 1)).toBe(1);
  type Organized = {
    parse_run_id: number;
    policy_version: number;
    source_account_id: string;
    reference_json: string;
    account_id: string;
    reason: string;
    status: string;
  };
  const organized = async () =>
    (
      await db
        .prepare(
          `SELECT o.parse_run_id,o.policy_version,o.source_account_id,sa.reference_json,m.account_id,m.reason,m.status
           FROM effective_identity_observations o JOIN source_accounts sa ON sa.id=o.source_account_id
           JOIN account_mappings m ON m.id=o.effective_account_mapping_id
           WHERE o.parse_run_id IN (180,181,182,183) ORDER BY o.parse_run_id`,
        )
        .all<Organized>()
    ).results;
  const bare = JSON.stringify(["sbi-securities:foreign"]);
  // What policy 1 recorded: all four datasets on one source account and entity.
  const before = await organized();
  expect(before.map((row) => row.reference_json)).toEqual([bare, bare, bare, bare]);
  expect(new Set(before.map((row) => row.account_id)).size).toBe(1);
  const ledger = before[0]!;
  const ledgerRevisions = () =>
    db
      .prepare("SELECT * FROM account_mappings WHERE source_account_id=? ORDER BY revision")
      .bind(ledger.source_account_id)
      .all();
  const ledgerBefore = (await ledgerRevisions()).results;

  // Only the trade, positions and balances parses are candidates again.
  expect(await identitySweep(db, resolveIdentity, 8, "sbi-securities")).toEqual({
    processedRuns: 3,
    identifiedRuns: 3,
    identifiedObservations: 3,
  });
  expect(await identitySweep(db, resolveIdentity, 8, "sbi-securities")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  const after = await organized();
  // History keeps its policy-1 run, key, source account, entity and mapping.
  expect(after[0]).toEqual(ledger);
  expect((await ledgerRevisions()).results).toEqual(ledgerBefore);
  // The other three are unresolved on accounts scoped to their own capture,
  // each with its own entity, none of them the cash ledger's.
  const scoped = (id: number, field: string) =>
    expect.objectContaining({
      parse_run_id: id,
      policy_version: 3,
      reference_json: JSON.stringify([
        "sbi-securities:foreign",
        `missing-${field}`,
        "fetch-run",
        String(id),
      ]),
      reason: `missing-${field}`,
      status: "unresolved",
    });
  expect(after.slice(1)).toEqual([
    scoped(181, "specificAccountCode"),
    scoped(182, "specificAccountCode"),
    scoped(183, "accountKind"),
  ]);
  expect(new Set(after.map((row) => row.account_id)).size).toBe(4);
  // Append-only: every policy-1 run still names the bare source account.
  expect(
    await count(
      "identity_observations",
      `source_account_id='${ledger.source_account_id}' AND identity_run_id IN (SELECT id FROM identity_runs WHERE parse_run_id IN (180,181,182,183) AND policy_version=1)`,
    ),
  ).toBe(4);
});

test("empty SBI Securities parses take the empty fast path at their dataset's required version (ADR 0117)", async () => {
  await db.prepare("INSERT OR IGNORE INTO sources VALUES('sbi-securities','synthetic')").run();
  // Empty parses: a trade sealed at 1, positions sealed at 2, cash balances
  // never identified, and the cash history sealed at 1 and never identified.
  const cases = [
    [3800, "foreign-trade-records", 1],
    [3801, "foreign-cash-positions", 2],
    [3802, "foreign-cash-balances", null],
    [3803, "foreign-cash-history", 1],
    [3804, "foreign-cash-history", null],
  ] as const;
  for (const [id, dataset, sealed] of cases) {
    await seed(id, 0, "sbi-securities", true, () => [], dataset);
    if (sealed !== null)
      expect(await identifyParse(db, parse(id, "sbi-securities"), resolveIdentity, sealed)).toBe(0);
  }
  const reject: IdentityResolver = () => {
    throw new Error("empty resolver should not run");
  };
  expect(await identitySweep(db, reject, 40, "sbi-securities")).toEqual({
    processedRuns: 4,
    identifiedRuns: 4,
    identifiedObservations: 0,
  });
  expect(await identitySweep(db, reject, 40, "sbi-securities")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  const runs = await db
    .prepare(
      `SELECT r.parse_run_id,r.policy_version,pol.policy_release FROM identity_runs r
       JOIN identity_run_seals s ON s.identity_run_id=r.id
       JOIN identity_run_policies pol ON pol.identity_run_id=r.id
       WHERE r.parse_run_id BETWEEN 3800 AND 3804 ORDER BY r.parse_run_id,r.policy_version`,
    )
    .all();
  expect(runs.results).toEqual([
    { parse_run_id: 3800, policy_version: 1, policy_release: "identity-default-v1" },
    { parse_run_id: 3800, policy_version: 3, policy_release: "identity-default-v3" },
    { parse_run_id: 3801, policy_version: 2, policy_release: "identity-default-v2" },
    { parse_run_id: 3801, policy_version: 3, policy_release: "identity-default-v3" },
    { parse_run_id: 3802, policy_version: 3, policy_release: "identity-default-v3" },
    { parse_run_id: 3803, policy_version: 1, policy_release: "identity-default-v1" },
    // The cash history's module falls back: the base version, not the build's highest.
    { parse_run_id: 3804, policy_version: 1, policy_release: "identity-default-v1" },
  ]);
});

test("a shared currency identifier gains one policy-3 revision in all, which later runs of every source cite (ADR 0117)", async () => {
  // CHF stands in for USD and JPY: no other test here names it.
  await db.prepare("INSERT OR IGNORE INTO sources VALUES('sbi-securities','synthetic')").run();
  const chf = (account: string, extra: unknown) => (id: number) => [
    db
      .prepare(
        "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,?,'synthetic_balance','CHF','synthetic:chf',?)",
      )
      .bind(id, account, JSON.stringify(extra)),
  ];
  const identifier = await identityKey("ii", ["iso4217", "global", "CHF"]);
  const revisions = async () =>
    (
      await db
        .prepare(
          "SELECT id,revision,instrument_id,method,reason,policy_version,label,status FROM instrument_mappings WHERE identifier_id=? ORDER BY revision",
        )
        .bind(identifier)
        .all<{
          id: string;
          revision: number;
          instrument_id: string;
          method: string;
          reason: string;
          policy_version: number;
          label: string;
          status: string;
        }>()
    ).results;
  const cited = async (parseId: number) =>
    (
      await db
        .prepare(
          `SELECT DISTINCT u.instrument_mapping_id id FROM identity_runs r
           JOIN identity_observations o ON o.identity_run_id=r.id
           JOIN identity_instrument_uses u ON u.identity_observation_id=o.id
           WHERE r.parse_run_id=? AND u.identifier_id=?`,
        )
        .bind(parseId, identifier)
        .all<{ id: string }>()
    ).results.map((row) => row.id);
  // Another source names CHF first, at the base version.
  await seed(3900, 0, "smbc-bank", true, chf("smbc-bank:ordinary-yen", {}));
  expect(await identifyParse(db, parse(3900), resolveIdentity)).toBe(1);
  // An SBI foreign cash balance names it under policy 1, before the release.
  await seed(
    3901,
    0,
    "sbi-securities",
    true,
    chf("sbi-securities:foreign", { account: { accountKind: "SYNTHETIC" } }),
    "foreign-cash-balances",
  );
  expect(await identifyParse(db, parse(3901, "sbi-securities"), resolveIdentity, 1)).toBe(1);
  const before = await revisions();
  expect(before.map((row) => row.policy_version)).toEqual([1]);

  await identitySweep(db, resolveIdentity, 40, "sbi-securities");
  const after = await revisions();
  // One policy-3 rule revision, equal except for its id, revision and version.
  expect(after).toHaveLength(2);
  const { id: _old, revision: _r1, policy_version: _v1, ...was } = before[0]!;
  const { id: current, revision: _r2, policy_version: v3, ...now } = after[1]!;
  expect(now).toEqual(was);
  expect(v3).toBe(3);

  // Later runs of other sources, at their own versions, append nothing and
  // cite the policy-3 revision; the earlier runs keep citing what they recorded.
  await seed(3902, 0, "smbc-bank", true, chf("smbc-bank:ordinary-yen", {}));
  expect(await identifyParse(db, parse(3902), resolveIdentity)).toBe(1);
  await seed(3903, 0, "mizuho-bank", true, chf("mizuho-bank:ordinary:001:1234567", {}));
  expect(await identifyParse(db, parse(3903, "mizuho-bank"), resolveIdentity)).toBe(1);
  expect(
    await db
      .prepare("SELECT policy_version FROM identity_runs WHERE parse_run_id=3903")
      .first<number>("policy_version"),
  ).toBe(2);
  expect(await revisions()).toEqual(after);
  expect(await cited(3902)).toEqual([current]);
  expect(await cited(3903)).toEqual([current]);
  expect(await cited(3900)).toEqual([before[0]!.id]);
});

test("all four observation kinds preserve their instrument roles and provenance", async () => {
  await seed(108);
  await db.batch([
    db.prepare(
      "INSERT INTO transaction_observations(parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(108,'smbc-bank:ordinary-yen','JPY','synthetic-transaction','{}')",
    ),
    db.prepare(
      "INSERT INTO position_observations(parse_run_id,source_account,security_code,quantity_text,quantity_scale,currency,raw_locator,extra_json) VALUES(108,'smbc-bank:ordinary-yen','synthetic-product','0',0,'JPY','synthetic-position','{}')",
    ),
    db.prepare(
      "INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,currency,raw_locator,extra_json) VALUES(108,'smbc-bank:ordinary-yen','synthetic-product','synthetic-valuation','JPY','synthetic-valuation','{}')",
    ),
  ]);
  expect(await identifyParse(db, parse(108), otherIdentity)).toBe(4);
  const kinds = await db
    .prepare("SELECT kind FROM current_identity_observations WHERE parse_run_id=108 ORDER BY kind")
    .all<{ kind: string }>();
  expect(kinds.results.map((r) => r.kind)).toEqual([
    "balance",
    "position",
    "transaction",
    "valuation",
  ]);
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM effective_identity_instruments u JOIN current_identity_observations o ON o.id=u.identity_observation_id WHERE o.parse_run_id=108 AND role='unit'",
      )
      .first<number>("n"),
  ).toBe(4);
});

test("empty error parses cannot be published and sealed rows cannot gain later uses", async () => {
  await seed(109, 0, "smbc-bank", false);
  await expect(identifyParse(db, parse(109), otherIdentity)).rejects.toThrow();
  const use = await db.prepare("SELECT * FROM identity_instrument_uses LIMIT 1").first<{
    identity_observation_id: string;
    identifier_id: string;
    instrument_mapping_id: string;
  }>();
  await expect(
    db
      .prepare("INSERT INTO identity_instrument_uses VALUES(?,'usage-unit',?,?)")
      .bind(use!.identity_observation_id, use!.identifier_id, use!.instrument_mapping_id)
      .run(),
  ).rejects.toThrow();
});

test("duplicate instrument roles fail closed before sealing", async () => {
  await seed(110);
  const duplicate: IdentityResolver = (value) => {
    const plan = otherIdentity(value);
    plan.instruments.push({ ...plan.instruments[0]!, value: "USD" });
    return plan;
  };
  await expect(identifyParse(db, parse(110), duplicate)).rejects.toThrow(
    "identity_duplicate_instrument_role",
  );
  expect(await count("current_identity_observations", "parse_run_id=110")).toBe(0);
  expect(await identifyParse(db, parse(110), otherIdentity)).toBe(1);
});

test("new policy revises label and status claims without changing stable entity continuity", async () => {
  await seed(111, 1, "v-point");
  const resolver =
    (label: string): IdentityResolver =>
    (value) => {
      const plan = otherIdentity(value);
      plan.account.label = label;
      plan.account.status = "identified";
      plan.instruments[0]!.label = label;
      return plan;
    };
  await identifyParse(db, parse(111, "v-point"), resolver("old synthetic claim"), 1);
  const before = await db
    .prepare(
      "SELECT m.account_id FROM current_account_mappings m JOIN source_accounts a ON a.id=m.source_account_id WHERE a.source_id='v-point' AND m.label='old synthetic claim'",
    )
    .first<string>("account_id");
  await identifyParse(db, parse(111, "v-point"), resolver("new synthetic claim"), 12);
  await identifyParse(db, parse(111, "v-point"), resolver("stale synthetic claim"), 2);
  const after = await db
    .prepare(
      "SELECT m.account_id,m.label,m.status FROM current_account_mappings m JOIN source_accounts a ON a.id=m.source_account_id WHERE a.source_id='v-point' AND m.label='new synthetic claim'",
    )
    .first<{ account_id: string; label: string; status: string }>();
  expect(after).toEqual({
    account_id: before!,
    label: "new synthetic claim",
    status: "identified",
  });
  expect(
    await db
      .prepare("SELECT label FROM current_instrument_mappings WHERE policy_version=12")
      .first<string>("label"),
  ).toBe("new synthetic claim");
  const current = await db
    .prepare(
      "SELECT source_account_id,account_id,revision FROM current_account_mappings WHERE label='new synthetic claim'",
    )
    .first<{ source_account_id: string; account_id: string; revision: number }>();
  await reviseIdentity(db, {
    kind: "account",
    referenceId: current!.source_account_id,
    targetId: current!.account_id,
    expectedRevision: current!.revision,
    reason: "Confirm current identity",
  });
  expect(
    await db
      .prepare("SELECT label FROM current_account_mappings WHERE source_account_id=?")
      .bind(current!.source_account_id)
      .first<string>("label"),
  ).toBe("new synthetic claim");
});

test("large runs advance durable row checkpoints without repeating completed resolver work", async () => {
  await seed(112, 401);
  let calls = 0;
  const resolver: IdentityResolver = (input) => {
    calls++;
    return otherIdentity(input);
  };
  expect(await identifyParse(db, parse(112), resolver)).toBe(200);
  expect(await count("current_identity_observations", "parse_run_id=112")).toBe(0);
  expect(await identifyParse(db, parse(112), resolver)).toBe(200);
  expect(await identifyParse(db, parse(112), resolver)).toBe(1);
  expect(calls).toBe(401);
  expect(await count("current_identity_observations", "parse_run_id=112")).toBe(401);
});

test("SQL cannot publish an empty identity run of a failed parse", async () => {
  await seed(113, 0, "smbc-bank", false);
  await db
    .prepare("INSERT INTO identity_runs VALUES('failed-empty-identity',113,1,'synthetic')")
    .run();
  await expect(
    db
      .prepare("INSERT INTO identity_run_seals VALUES('failed-empty-identity',0,'synthetic')")
      .run(),
  ).rejects.toThrow();
});

test("empty Vpass projections batch at most40 runs with mandatory trusted pins and no resolver calls", async () => {
  // What `vpass(id, "card-001", false)` and then `sidecar(id + 1000, id)`
  // write for each run, in their order, as one batch: a batch per helper cost
  // 940 prepares, 854 binds and 213 batches or runs, each a round trip to
  // workerd.
  await db.batch(
    Array.from({ length: 43 }, (_, n) => 3000 + n).flatMap((id) => [
      ...seedStatements(id, 0, "vpass", true, () => [], "synthetic"),
      ...publishParseStatements({ prepare }, id),
      ...vpassStatements(id, "card-001", false),
      ...(id === 3042
        ? []
        : [
            ...sidecarStatements(id + 1000, id, `vpass-card-v1-${"a".repeat(64)}`, "card-001"),
            sealStatement(id + 1000),
          ]),
    ]),
  );
  const accountsBefore = await count("account_mappings");
  const instrumentsBefore = await count("instrument_mappings");
  let resolverCalls = 0;
  const resolver: IdentityResolver = (input) => {
    resolverCalls++;
    return providerIdentity(input);
  };
  const batchSizes: number[] = [];
  const measured = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return target.prepare.bind(target);
      if (key === "batch")
        return (statements: D1PreparedStatement[]) => {
          batchSizes.push(statements.length);
          return target.batch(statements);
        };
      return Reflect.get(target, key, target);
    },
  });
  expect(await identitySweep(measured, resolver, 40, "vpass")).toEqual({
    processedRuns: 40,
    identifiedRuns: 40,
    identifiedObservations: 0,
  });
  // Runs, their policy records, mandatory pins and seals: one batch of four.
  expect(batchSizes).toEqual([4]);
  expect(
    await count(
      "identity_vpass_bindings",
      "identity_run_id IN(SELECT id FROM identity_runs WHERE parse_run_id>=3000)",
    ),
  ).toBe(40);
  expect(await identitySweep(db, resolver, 40, "vpass")).toEqual({
    processedRuns: 3,
    identifiedRuns: 3,
    identifiedObservations: 0,
  });
  expect(
    await count(
      "identity_vpass_bindings",
      "identity_run_id IN(SELECT id FROM identity_runs WHERE parse_run_id>=3000)",
    ),
  ).toBe(42);
  expect(
    await db
      .prepare("SELECT policy_version FROM identity_runs WHERE parse_run_id=3042")
      .first<number>("policy_version"),
  ).toBe(1);
  expect(await identitySweep(db, resolver, 40, "vpass")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  expect(resolverCalls).toBe(0);
  expect(await count("account_mappings")).toBe(accountsBefore);
  expect(await count("instrument_mappings")).toBe(instrumentsBefore);
}, 30000);

test("empty batching excludes failed parses, failed acquisitions, unsealed and excluded runs", async () => {
  await db.prepare("INSERT INTO sources VALUES('empty-fixture','synthetic')").run();
  for (let id = 3500; id < 3505; id++) await seed(id, 0, "empty-fixture", id !== 3501);
  await db
    .prepare("UPDATE fetch_run_reports SET normalized_outcome='failure' WHERE fetch_run_id=3502")
    .run();
  await db.prepare("DELETE FROM fetch_run_seals WHERE fetch_run_id=3503").run();
  await db
    .prepare("INSERT INTO fetch_run_annotations VALUES(3504,'exclude_from_financial_views')")
    .run();
  const reject: IdentityResolver = () => {
    throw new Error("empty resolver should not run");
  };
  expect(await identitySweep(db, reject, 40, "empty-fixture")).toEqual({
    processedRuns: 1,
    identifiedRuns: 1,
    identifiedObservations: 0,
  });
  expect(await count("identity_runs", "parse_run_id BETWEEN 3501 AND 3504")).toBe(0);
  expect(await identitySweep(db, reject, 40, "empty-fixture")).toEqual({
    processedRuns: 0,
    identifiedRuns: 0,
    identifiedObservations: 0,
  });
  for (const id of [3505, 3506]) await seed(id, 0, "empty-fixture");
  const concurrent = await Promise.all([
    identitySweep(db, reject, 40, "empty-fixture"),
    identitySweep(db, reject, 40, "empty-fixture"),
  ]);
  expect(concurrent.reduce((n, result) => n + result.identifiedRuns, 0)).toBe(2);
  expect(
    await count(
      "identity_run_seals",
      "identity_run_id IN(SELECT id FROM identity_runs WHERE parse_run_id IN(3505,3506))",
    ),
  ).toBe(2);
});

test("one row of any observation kind prevents the empty fast path", async () => {
  const inserts = [
    "INSERT INTO transaction_observations(parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(?,'fixture','JPY','$','{}')",
    "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,'fixture','balance','JPY','$','{}')",
    "INSERT INTO position_observations(parse_run_id,source_account,security_code,quantity_text,quantity_scale,raw_locator,extra_json) VALUES(?,'fixture','EXAMPLE','1',0,'$','{}')",
    "INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,currency,raw_locator,extra_json) VALUES(?,'fixture','EXAMPLE','value','JPY','$','{}')",
  ];
  for (let i = 0; i < inserts.length; i++) {
    await seed(3600 + i, 0, "empty-fixture");
    await db
      .prepare(inserts[i]!)
      .bind(3600 + i)
      .run();
  }
  let calls = 0;
  const resolver: IdentityResolver = (input) => {
    calls++;
    return otherIdentity(input);
  };
  expect(await identitySweep(db, resolver, 40, "empty-fixture")).toEqual({
    processedRuns: 4,
    identifiedRuns: 4,
    identifiedObservations: 4,
  });
  expect(calls).toBe(4);
});

test("a 40-run sweep stops at 200 observations and the next sweep identifies the rest", async () => {
  // The scheduled identity stage takes 40 runs a tick (IDENTITY_RUNS_PER_TICK,
  // docs/observation-lanes.md): the row cap, not the run cap, decides here.
  await db.prepare("INSERT INTO sources VALUES('row-cap-fixture','synthetic')").run();
  // 36 empty runs and four the size of the largest production Vpass page (69).
  for (let id = 3700; id < 3740; id++) await seed(id, id >= 3736 ? 69 : 0, "row-cap-fixture");
  expect(await identitySweep(db, otherIdentity, 40, "row-cap-fixture")).toEqual({
    processedRuns: 39,
    identifiedRuns: 38,
    identifiedObservations: 200,
  });
  // The third large run stopped at the 200th row: its pages are kept, but no
  // row of it is current until the run is sealed; the fourth was not reached.
  expect(await count("current_identity_observations", "parse_run_id IN(3736,3737)")).toBe(138);
  expect(await count("current_identity_observations", "parse_run_id IN(3738,3739)")).toBe(0);
  expect(await identitySweep(db, otherIdentity, 40, "row-cap-fixture")).toEqual({
    processedRuns: 2,
    identifiedRuns: 2,
    identifiedObservations: 7 + 69,
  });
  expect(await count("current_identity_observations", "parse_run_id BETWEEN 3736 AND 3739")).toBe(
    4 * 69,
  );
}, 30000);
