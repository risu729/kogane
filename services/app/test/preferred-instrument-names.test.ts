import { env } from "cloudflare:test";
import { d1Executor } from "../../../packages/read-model/src/d1";
import { beforeAll, expect, it } from "vitest";
import {
  NAME_EVIDENCE_GATE_SQL,
  PREFERRED_INSTRUMENT_NAMES_SQL,
  preferredInstrumentNames,
} from "../../../packages/application/src/query/preferred-instrument-names";
import type { SqlExecutor } from "../../../packages/read-model/src/reader";
import { publishParse, seedRegistry, seedRun, supersedeParse } from "./fixtures";
import { identifyParse } from "../../processor/src/identity-store";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  observationOrganizations,
  organizeRows,
} from "../../../packages/application/src/query/observation-organization.ts";

beforeAll(async () => {
  await seedRegistry();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','sbi-securities')",
    ),
    env.DB.prepare(
      "INSERT INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','sbi-securities')",
    ),
  ]);
});

async function seed(
  names: {
    code: string;
    label: string;
    market?: string;
    kind?: "position" | "transaction" | "valuation";
  }[],
  // A re-parse of an existing artifact: the same publication key, so one run
  // can supersede the other the way the pipeline writer does.
  reparse?: { artifactId: number; version: string },
) {
  const artifactId =
    reparse?.artifactId ?? (await seedRun({ count: 1, source: "sbi-securities" })).artifacts[0]!.id;
  const parse = await env.DB.prepare(`INSERT INTO parse_runs
    (fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
    VALUES (?,'name-fixture',?,'2099-01-01','ok','[]') RETURNING id`)
    .bind(artifactId, reparse?.version ?? "1")
    .first<{ id: number }>();
  await publishParse(parse!.id);
  // One batch, in input order: the same rows and ids as one insert per name,
  // without a database round trip per name (501 of them in the scale test,
  // over a third of its time).
  const inserts = names.map((name) => {
    if (name.kind === "transaction")
      return env.DB.prepare(`INSERT INTO transaction_observations
        (parse_run_id,source_account,currency,raw_locator,extra_json)
        VALUES (?,'sbi-securities:domestic','JPY','synthetic',?)`).bind(
        parse!.id,
        JSON.stringify({
          issueCode: name.code,
          issueName: name.label,
          marketLabel: name.market ?? "TKY",
          accountLabel: "一般",
        }),
      );
    if (name.kind === "valuation")
      return env.DB.prepare(`INSERT INTO valuation_observations
        (parse_run_id,source_account,subject,metric,currency,raw_locator,extra_json)
        VALUES (?,'sbi-securities:domestic',?,'evaluation_amount','JPY','synthetic',?)`).bind(
        parse!.id,
        name.code,
        JSON.stringify({ issueName: name.label, _kogane: { marketCode: name.market ?? "TKY" } }),
      );
    return env.DB.prepare(`INSERT INTO position_observations
      (parse_run_id,source_account,security_code,security_name,market,currency,quantity_text,quantity_scale,raw_locator,extra_json)
      VALUES (?,'sbi-securities:domestic',?,?,?,'JPY','1',0,'synthetic','{}')`).bind(
      parse!.id,
      name.code,
      name.label,
      name.market ?? "TKY",
    );
  });
  if (inserts.length) await env.DB.batch(inserts);
  const verified =
    await env.DB.prepare(`SELECT p.id,a.id artifact_id,a.source_id,r.producer_id,a.fetch_run_id
    FROM parse_runs p JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id
    JOIN financial_fetch_runs r ON r.id=a.fetch_run_id WHERE p.id=?`)
      .bind(parse!.id)
      .first<{
        id: number;
        artifact_id: number;
        source_id: string;
        producer_id: string;
        fetch_run_id: number;
      }>();
  while (await identifyParse(env.DB, verified!, resolveIdentity)) {
    // Resume the production writer's bounded pages until the run is sealed.
  }
  const identifiers = await env.DB.prepare(`SELECT d.id,d.value,d.scope,m.label
    FROM instrument_identifiers d JOIN current_instrument_mappings m ON m.identifier_id=d.id
    WHERE d.namespace='mic-symbol'`).all<{
    id: string;
    value: string;
    scope: string;
    label: string;
  }>();
  return { parseId: parse!.id, artifactId, identifiers: identifiers.results };
}

it("prefers an observed Japanese name for the exact listing and keeps B and mappings unchanged", async () => {
  const data = await seed([
    { code: "NAME1", label: "Example Corp" },
    { code: "NAME1", label: "エグザンプル" },
    { code: "NAME2", label: "Different Corp" },
    { code: "NAME2", label: "日本企業", market: "NGY" },
  ]);
  const names = await preferredInstrumentNames(
    d1Executor(env.DB),
    data.identifiers.map((row) => row.id),
  );
  const first = data.identifiers.find((row) => row.value === "NAME1")!;
  expect(first.label).toBe("Example Corp");
  expect(names.get(first.id)).toMatchObject({
    label: "エグザンプル",
    reason: "observed-japanese-script",
    origin: { kind: "position" },
  });
  const other = data.identifiers.find((row) => row.value === "NAME2" && row.scope === "XTKS")!;
  expect(names.get(other.id)).toEqual({
    label: "Different Corp",
    reason: "provider-current",
    decisionOrigin: "automatic",
    origin: null,
  });
  const han = data.identifiers.find((row) => row.value === "NAME2" && row.scope === "XNGO")!;
  expect(names.get(han.id)?.label).toBe("日本企業");
  expect(
    await env.DB.prepare(
      "SELECT security_name FROM position_observations WHERE parse_run_id=? ORDER BY id LIMIT 1",
    )
      .bind(data.parseId)
      .first("security_name"),
  ).toBe("Example Corp");
  expect(
    await env.DB.prepare("SELECT label FROM current_instrument_mappings WHERE identifier_id=?")
      .bind(first.id)
      .first("label"),
  ).toBe("Example Corp");
});

it("protects manual labels and ignores names from a superseded parse", async () => {
  const data = await seed([
    { code: "MANUAL", label: "Example" },
    { code: "MANUAL", label: "日本企業" },
  ]);
  const id = data.identifiers.find((row) => row.value === "MANUAL")!.id;
  await env.DB.prepare(`INSERT INTO instrument_mappings
    SELECT 'manual-name',identifier_id,revision+1,instrument_id,'manual','reviewed',policy_version,'2099','User chosen',status
    FROM current_instrument_mappings WHERE identifier_id=?`)
    .bind(id)
    .run();
  expect((await preferredInstrumentNames(d1Executor(env.DB), [id])).get(id)).toEqual({
    label: "User chosen",
    reason: "manual",
    decisionOrigin: "unknown",
    origin: null,
  });
  // An older parse of the same artifact, published first and then replaced
  // by the data parse: its names are history, not the provider's current name.
  const stale = await seed(
    [
      { code: "STALE", label: "Example" },
      { code: "STALE", label: "日本企業" },
    ],
    { artifactId: data.artifactId, version: "0" },
  );
  const staleId = stale.identifiers.find((row) => row.value === "STALE")!.id;
  await supersedeParse(stale.parseId, data.parseId);
  expect((await preferredInstrumentNames(d1Executor(env.DB), [staleId])).get(staleId)).toEqual({
    label: "Example",
    reason: "provider-current",
    decisionOrigin: "automatic",
    origin: null,
  });
});

/** The store, recording each statement it runs and its arguments. */
function recording() {
  const store = d1Executor(env.DB);
  const statements: { sql: string; args: readonly unknown[] }[] = [];
  const sql: SqlExecutor = {
    all: (text, args) => (statements.push({ sql: text, args }), store.all(text, args)),
    first: (text, args) => (statements.push({ sql: text, args }), store.first(text, args)),
  };
  return { sql, statements };
}

it("walks the identity runs only for identifiers an SBI Securities security use can name", async () => {
  const data = await seed([
    { code: "GATED", label: "Example Corp" },
    { code: "GATED", label: "ゲート企業" },
  ]);
  // The positions' JPY is a `unit` use, never a `security` one: no name evidence.
  const units = await env.DB.prepare(`SELECT d.id FROM instrument_identifiers d
    JOIN current_instrument_mappings m ON m.identifier_id=d.id WHERE d.namespace='iso4217'`).all<{
    id: string;
  }>();
  expect(units.results.length).toBeGreaterThan(0);
  const unitIds = units.results.map((row) => row.id);
  const stock = data.identifiers.find((row) => row.value === "GATED")!.id;

  const deposits = recording();
  const unitNames = await preferredInstrumentNames(deposits.sql, unitIds);
  expect(deposits.statements.map((row) => row.sql)).toEqual([NAME_EVIDENCE_GATE_SQL]);
  expect(unitNames.size).toBe(unitIds.length);

  const mixed = recording();
  const ids = [...unitIds, stock];
  const names = await preferredInstrumentNames(mixed.sql, ids);
  expect(mixed.statements.map((row) => row.sql)).toEqual([
    NAME_EVIDENCE_GATE_SQL,
    PREFERRED_INSTRUMENT_NAMES_SQL,
  ]);
  expect(mixed.statements[1]!.args).toEqual([JSON.stringify([stock])]);
  expect(names.get(stock)).toMatchObject({
    label: "ゲート企業",
    reason: "observed-japanese-script",
  });

  // The gate changes the cost, never the answer: the name read over every
  // identifier answers the same.
  const whole = await env.DB.prepare(PREFERRED_INSTRUMENT_NAMES_SQL).bind(JSON.stringify(ids)).all<{
    referenceId: string;
    label: string;
    reason: string;
    decisionOrigin: string;
    kind: string | null;
    observationId: number | null;
  }>();
  expect(new Map([...names].sort(([a], [b]) => a.localeCompare(b)))).toEqual(
    new Map(
      whole.results
        .map(
          (row) =>
            [
              row.referenceId,
              {
                label: row.label,
                reason: row.reason,
                decisionOrigin: row.decisionOrigin,
                origin:
                  row.kind !== null && row.observationId !== null
                    ? { kind: row.kind, id: row.observationId }
                    : null,
              },
            ] as const,
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  );

  // The gate reads uses by identifier, never the table or the identity runs.
  const plan = await env.DB.prepare("EXPLAIN QUERY PLAN " + NAME_EVIDENCE_GATE_SQL)
    .bind(JSON.stringify(ids))
    .all<{ detail: string }>();
  const details = plan.results.map((row) => row.detail);
  expect(details).toContain(
    "SEARCH u USING INDEX identity_instrument_uses_identifier (identifier_id=? AND role=?)",
  );
  expect(details.some((detail) => /^SCAN (u|o|pub)\b/u.test(detail))).toBe(false);
  expect(details.some((detail) => detail.startsWith("MATERIALIZE eligible"))).toBe(false);
});

it("deduplicates requested IDs and rejects an oversized lookup", async () => {
  expect((await preferredInstrumentNames(d1Executor(env.DB), [])).size).toBe(0);
  await expect(
    preferredInstrumentNames(
      d1Executor(env.DB),
      Array.from({ length: 501 }, (_, i) => String(i)),
    ),
  ).rejects.toThrow("preferred_instrument_name_budget_invalid");
});

it("uses transaction and valuation name evidence with stable selection across input order", async () => {
  const data = await seed([
    { code: "TXNAME", label: "Example Corp" },
    { code: "TXNAME", label: "名称企業", kind: "transaction" },
    { code: "VALNAME", label: "Example Corp" },
    { code: "VALNAME", label: "名称企業", kind: "valuation" },
    { code: "STABLE", label: "名称企業" },
    { code: "STABLE", label: "ベータ", kind: "transaction" },
    { code: "STABLE", label: "アルファ", kind: "valuation" },
  ]);
  const selected = await preferredInstrumentNames(
    d1Executor(env.DB),
    data.identifiers.map((row) => row.id).reverse(),
  );
  expect(selected.get(data.identifiers.find((row) => row.value === "TXNAME")!.id)).toMatchObject({
    label: "名称企業",
    origin: { kind: "transaction" },
  });
  expect(selected.get(data.identifiers.find((row) => row.value === "VALNAME")!.id)).toMatchObject({
    label: "名称企業",
    origin: { kind: "valuation" },
  });
  expect(selected.get(data.identifiers.find((row) => row.value === "STABLE")!.id)).toMatchObject({
    label: "アルファ",
    origin: { kind: "valuation" },
  });
});

it("observation organization shares preferred names and evidence while retaining source fields", async () => {
  const data = await seed([
    { code: "INTEGRATED", label: "Original English" },
    { code: "INTEGRATED", label: "日本企業", kind: "transaction" },
    { code: "INTEGRATED", label: "日本企業", kind: "valuation" },
  ]);
  const positions = await env.DB.prepare(
    "SELECT id,security_name,security_code FROM position_observations WHERE parse_run_id=?",
  )
    .bind(data.parseId)
    .all<{ id: number; security_name: string; security_code: string }>();
  const rows = await organizeRows(d1Executor(env.DB), "position", positions.results);
  expect(rows[0]).toMatchObject({
    security_name: "Original English",
    security_code: "INTEGRATED",
    organization: { state: "organized" },
  });
  expect(rows[0]!.organization.instruments.find((i) => i.role === "security")).toMatchObject({
    label: "日本企業",
    nameEvidence: {
      reason: "observed-japanese-script",
      origin: { kind: "transaction", id: expect.any(Number) },
    },
  });
  expect(positions.results[0]).not.toHaveProperty("organization");
  const reference = data.identifiers.find((row) => row.value === "INTEGRATED")!.id;
  await env.DB.prepare(`INSERT INTO instrument_mappings SELECT 'integration-manual',identifier_id,revision+1,
    instrument_id,'manual','chosen label',policy_version,'2100','Chosen name',status
    FROM current_instrument_mappings WHERE identifier_id=?`)
    .bind(reference)
    .run();
  const manual = await observationOrganizations(d1Executor(env.DB), [
    { kind: "position", id: positions.results[0]!.id },
  ]);
  expect(
    manual
      .get(`position:${positions.results[0]!.id}`)!
      .instruments.find((i) => i.role === "security"),
  ).toMatchObject({
    label: "Chosen name",
    method: "manual",
    nameEvidence: { reason: "manual", origin: null },
  });
});

it("organizes more than 500 distinct instruments without exceeding the name lookup budget", async () => {
  const data = await seed(
    Array.from({ length: 501 }, (_, i) => ({ code: `PAGE-${i}`, label: `企業${i}` })),
  );
  const positions = await env.DB.prepare(
    "SELECT id FROM position_observations WHERE parse_run_id=?",
  )
    .bind(data.parseId)
    .all<{ id: number }>();
  const result = await observationOrganizations(
    d1Executor(env.DB),
    positions.results.map(({ id }) => ({ kind: "position", id })),
  );
  expect(result.size).toBe(501);
  for (const organization of result.values()) {
    expect(
      organization.instruments.find((instrument) => instrument.role === "security")?.nameEvidence
        ?.reason,
    ).toBe("observed-japanese-script");
  }
}, 30_000);
