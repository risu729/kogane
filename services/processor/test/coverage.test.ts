// Parser coverage contract in the production Worker (design review D01/D13,
// PR-07): the current migration chain applies the coverage policy, contract v2 rows are
// written in the pending phase and published with the parse run, legacy
// parsers write nothing, an invalid contract is a terminal parser failure,
// and the shadow comparison route exposes identifiers only.
import { afterAll, expect } from "bun:test";
import type { Miniflare } from "miniflare";
import { parseJob, sweep } from "../src/worker.ts";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { SNAPSHOT_DATASETS, snapshotCtes } from "../../../packages/parsers/src/snapshot-query.ts";
import { EXPECTED_UNIT_POLICIES } from "./expected-unit-policies.ts";
import { PARSERS } from "../../../packages/parsers/src/parsers/registry.ts";
import { smbcDirectBalance } from "../../../packages/parsers/src/parsers/smbc-direct.ts";
import type { ArtifactMeta } from "../../../packages/parsers/src/types.ts";
import { settledTest } from "./support/settle.ts";

// The reader's relations on the production schema (packages/read-model concepts).
const RELATIONS = {
  fetchArtifacts: "observation_fetch_artifacts",
  fetchRuns: "observation_fetch_runs",
  parseRuns: "parse_runs",
  publishedParseRuns: "published_parse_runs",
};

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});

const BALANCE = { amount: 12345, currency: "JPY", observedAt: "2026-09-07T00:00:00.000Z" };
const first = <T>(sql: string, ...args: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...args)
    .first<T>();
const all = <T>(sql: string, ...args: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...args)
    .all<T>()
    .then((result) => result.results);

test("the migration chain names every explicit policy and preserves other run-scoped containers", async () => {
  const tables = await all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('parse_issues','parse_coverage_claims','dataset_snapshot_policies') ORDER BY name",
  );
  expect(tables.map((row) => row.name)).toEqual([
    "dataset_snapshot_policies",
    "parse_coverage_claims",
    "parse_issues",
  ]);
  const policies = await all<{
    source_id: string;
    parser_name: string;
    dataset: string;
    policy_id: string;
    unit_scope: string;
    snapshot_selection: number;
  }>(
    "SELECT source_id,parser_name,dataset,policy_id,unit_scope,snapshot_selection FROM dataset_snapshot_policies ORDER BY parser_name,dataset",
  );
  const containers = policies.filter((row) => row.snapshot_selection === 1);
  expect(containers.map(({ parser_name, dataset }) => [parser_name, dataset])).toEqual(
    SNAPSHOT_DATASETS.map(([parserName, dataset]) => [parserName, dataset]).sort(),
  );
  expect(policies).toHaveLength(
    SNAPSHOT_DATASETS.length +
      EXPECTED_UNIT_POLICIES.filter((row) => row.snapshot_selection === 0).length,
  );
  expect(
    policies.filter((row) => row.snapshot_selection !== 1 || row.unit_scope !== "run"),
  ).toEqual(
    EXPECTED_UNIT_POLICIES.map(
      ({ source_id, parser_name, dataset, policy_id, unit_scope, snapshot_selection }) => ({
        source_id,
        parser_name,
        dataset,
        policy_id,
        unit_scope,
        snapshot_selection,
      }),
    ),
  );
  expect(
    policies
      .filter(
        (row) =>
          row.unit_scope === "run" &&
          row.parser_name !== "recruit-point-balances" &&
          row.parser_name !== "jal-mileage-bank-miles-balance" &&
          row.parser_name !== "merpay-points-balance" &&
          row.parser_name !== "moppy-balance" &&
          row.parser_name !== "ponta-balance" &&
          row.parser_name !== "wester-points-balance" &&
          row.parser_name !== "yodobashi-balance" &&
          row.parser_name !== "st-george-balances" &&
          row.parser_name !== "prestia-bank-balances" &&
          row.parser_name !== "sbi-shinsei-exchange-rate" &&
          row.parser_name !== "sbi-shinsei-monthly-report-metadata" &&
          row.parser_name !== "sony-bank-realised-gains" &&
          row.parser_name !== "sony-bank-document-metadata" &&
          row.parser_name !== "moneyforward-detail-balances" &&
          row.parser_name !== "sbi-income-payments" &&
          row.parser_name !== "sbi-realised-gains" &&
          row.parser_name !== "myjcb-jpoint-history" &&
          row.parser_name !== "vpass-credit-snapshot" &&
          row.parser_name !== "sbi-shinsei-savings-activity",
      )
      .every((row) => row.policy_id === "legacy-warning-compat-v1"),
  ).toBe(true);
  expect(policies.find((row) => row.parser_name === "sony-bank-realised-gains")).toMatchObject({
    dataset: "realised-gains",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "yodobashi-balance")).toMatchObject({
    source_id: "yodobashi",
    dataset: "balance",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "wester-points-balance")).toMatchObject({
    source_id: "wester",
    dataset: "points-balance",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "ponta-balance")).toMatchObject({
    source_id: "ponta",
    dataset: "balance",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "moppy-balance")).toMatchObject({
    source_id: "moppy",
    dataset: "balance",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "merpay-points-balance")).toMatchObject({
    source_id: "mercari-family",
    dataset: "points-balance",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(
    policies.find((row) => row.parser_name === "jal-mileage-bank-miles-balance"),
  ).toMatchObject({
    source_id: "jal",
    dataset: "miles-balance",
    policy_id: "coverage-v1",
    unit_scope: "unit",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "recruit-point-balances")).toMatchObject({
    source_id: "recruit-point",
    dataset: "balances",
    policy_id: "coverage-v1",
    unit_scope: "run",
    snapshot_selection: 1,
  });
  expect(policies.find((row) => row.parser_name === "st-george-balances")?.policy_id).toBe(
    "coverage-v1",
  );
  expect(policies.find((row) => row.parser_name === "prestia-bank-balances")?.policy_id).toBe(
    "coverage-v1",
  );
  expect(
    await all(
      "SELECT policy_id,required_parser_version,replaces_previous_on_complete_empty FROM dataset_snapshot_policies WHERE parser_name='moneyforward-detail-balances'",
    ),
  ).toEqual([
    {
      policy_id: "coverage-v1",
      required_parser_version: "1.0.3",
      replaces_previous_on_complete_empty: 0,
    },
  ]);
  // 0053: the SBI Shinsei exchange-rate board is chosen by its coverage claim.
  expect(policies.find((row) => row.parser_name === "sbi-shinsei-exchange-rate")?.policy_id).toBe(
    "coverage-v1",
  );
  expect(
    policies.filter((row) =>
      ["sbi-income-payments", "sbi-realised-gains"].includes(row.parser_name),
    ),
  ).toEqual([
    {
      source_id: "sbi-securities",
      parser_name: "sbi-income-payments",
      dataset: "income-payments",
      policy_id: "coverage-v1",
      unit_scope: "unit",
      snapshot_selection: 1,
    },
    {
      source_id: "sbi-securities",
      parser_name: "sbi-realised-gains",
      dataset: "realised-gains",
      policy_id: "coverage-v1",
      unit_scope: "unit",
      snapshot_selection: 1,
    },
  ]);
  expect(containers.filter((row) => row.unit_scope === "unit")).toEqual(
    EXPECTED_UNIT_POLICIES.filter((row) => row.snapshot_selection === 1).map(
      ({ source_id, parser_name, dataset, policy_id, unit_scope, snapshot_selection }) => ({
        source_id,
        parser_name,
        dataset,
        policy_id,
        unit_scope,
        snapshot_selection,
      }),
    ),
  );
  // Every row that pins a version, under either policy, names one this build
  // deploys: the selection matches it exactly, so a stale pin would adopt
  // nothing (0056 moves the SBI Shinsei board to 1.0.1, 0059 to 1.0.2, 0084
  // every pinned row with the shared CSV reader release).
  const pinned = await all<{ parser_name: string; required_parser_version: string }>(
    "SELECT parser_name,required_parser_version FROM dataset_snapshot_policies WHERE required_parser_version IS NOT NULL ORDER BY parser_name",
  );
  expect(pinned.map((row) => row.parser_name)).toEqual([
    "d-point-balance",
    "epos-monthly-usage",
    "epos-payments",
    "epos-points",
    "epos-prepaid-balance",
    "jal-mileage-bank-miles-balance",
    "merpay-points-balance",
    "moneyforward-detail-balances",
    "moppy-balance",
    "mufg-card-billing-overview",
    "mufg-card-confirmed-usage",
    "myjcb-jpoint-history",
    "myjcb-statement-document-metadata",
    "myjcb-statement-document-metadata",
    "myjcb-statement-document-metadata",
    "ponta-balance",
    "prestia-bank-balances",
    "recruit-point-balances",
    "sbi-delivered-document-metadata",
    "sbi-foreign-cash-positions",
    "sbi-income-payments",
    "sbi-realised-gains",
    "sbi-shinsei-exchange-rate",
    "sbi-shinsei-monthly-report-metadata",
    "sbi-vc-document-metadata",
    "sbi-vc-document-metadata",
    "smart-ex-points-balance",
    "smbc-foreign-ordinary-balance",
    "sony-bank-document-metadata",
    "sony-bank-realised-gains",
    "st-george-balances",
    "sumishin-sbi-bank-balance",
    "vpass-credit-snapshot",
    "wester-points-balance",
    "yodobashi-balance",
  ]);
  for (const row of pinned)
    expect(
      PARSERS.some(
        (parser) =>
          parser.name === row.parser_name && parser.version === row.required_parser_version,
      ),
      `${row.parser_name}@${row.required_parser_version}`,
    ).toBe(true);
});

test("a converted parser publishes its claim with the parse run; a legacy parser writes nothing", async () => {
  await seedArtifact(
    env,
    300,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    BALANCE,
  );
  await seedArtifact(
    env,
    301,
    "sbi-securities",
    "foreign-cash-balances",
    "foreign-cash-balances.json",
    {
      listForeignScheduleCashBalances: {
        foreignCashBalances: [
          {
            currencyCashBalances: [
              {
                currencyCode: "USD",
                foreignScheduleCashBalances: [
                  { daysLater: 0, keepCash: "10.00", totalBalance: "1" },
                ],
              },
            ],
          },
        ],
      },
    },
  );
  await seedArtifact(
    env,
    302,
    "smbc-bank",
    "transactions-normalized",
    "transactions/20260901-20260907.normalized.json",
    {
      range: { start: "2026-09-01", end: "2026-09-07" },
      transactions: [],
      depositsTotal: 0,
      withdrawalsTotal: 0,
    },
  );
  await env.DB.prepare("UPDATE observation_scan_state SET cursor=0").run();
  await sweep(env);
  const runs = await all<{ fetch_artifact_id: number; status: string; id: number }>(
    "SELECT id,fetch_artifact_id,status FROM parse_runs WHERE fetch_artifact_id IN (300,301,302) ORDER BY fetch_artifact_id",
  );
  expect(runs.map((row) => row.status)).toEqual(["ok", "ok", "ok"]);
  const claims = await all<Record<string, unknown>>(
    "SELECT p.fetch_artifact_id,c.scope_key,c.completeness,c.membership_complete,c.observed_count,c.expected_count,c.policy_version,c.absence_meaning,c.parent_run_status,c.parent_run_failure_count FROM parse_coverage_claims c JOIN parse_runs p ON p.id=c.parse_run_id WHERE p.fetch_artifact_id IN (300,301,302) ORDER BY p.fetch_artifact_id",
  );
  expect(claims).toEqual([
    {
      fetch_artifact_id: 300,
      scope_key: "smbc-bank/balance-normalized",
      completeness: "complete",
      membership_complete: 1,
      observed_count: 1,
      expected_count: 1,
      policy_version: "coverage-v1",
      absence_meaning: "not-applicable",
      parent_run_status: "success",
      parent_run_failure_count: 0,
    },
    {
      fetch_artifact_id: 301,
      scope_key: "sbi-securities/foreign-cash-balances",
      completeness: "complete",
      membership_complete: 1,
      observed_count: 1,
      expected_count: null,
      policy_version: "coverage-v1",
      absence_meaning: "not-applicable",
      parent_run_status: "success",
      parent_run_failure_count: 0,
    },
  ]);
  const issues = await all<Record<string, unknown>>(
    "SELECT p.fetch_artifact_id,i.code,i.severity,i.impact FROM parse_issues i JOIN parse_runs p ON p.id=i.parse_run_id WHERE p.fetch_artifact_id IN (300,301,302)",
  );
  expect(issues).toEqual([
    { fetch_artifact_id: 301, code: "unknown_fields_preserved", severity: "info", impact: "none" },
  ]);
  // The warning string is stored as before, next to the typed issue.
  const published = await first<{ warnings_json: string }>(
    "SELECT warnings_json FROM parse_runs WHERE fetch_artifact_id=301 AND status='ok'",
  );
  expect(published!.warnings_json).toContain("totalBalance");
}, 30000);

test("contract rows are append-only", async () => {
  await expect(
    env.DB.prepare("UPDATE parse_coverage_claims SET completeness='partial'").run(),
  ).rejects.toThrow(/append-only/);
  await expect(env.DB.prepare("DELETE FROM parse_issues").run()).rejects.toThrow(/append-only/);
});

test("a claim on a pending parse run is invisible to coverage-v1 until the run publishes", async () => {
  await env.DB.prepare(
    "UPDATE dataset_snapshot_policies SET policy_id='coverage-v1' WHERE parser_name='smbc-direct-balance'",
  ).run();
  await seedArtifact(env, 303, "smbc-bank", "balance-normalized", "balance.normalized.json", {
    ...BALANCE,
    amount: 1,
  });
  await env.DB.prepare(
    "UPDATE fetch_artifacts SET fetched_at_ms=fetched_at_ms+3600000 WHERE id=303",
  ).run();
  const pending = await first<{ id: number }>(
    "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(303,'smbc-direct-balance','9.9.9','2026-09-08T00:00:00.000Z','pending','[]') RETURNING id",
  );
  await env.DB.prepare(
    "INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count) VALUES(?,'container:smbc-bank/balance-normalized','smbc-bank/balance-normalized','complete-container','complete',1,1,1,'[\"json:$\"]','coverage-v1',NULL,'not-applicable','success',0)",
  )
    .bind(pending!.id)
    .run();
  const current = async () =>
    (await mf
      .dispatchFetch("https://pipeline.internal/snapshot-policy/compare")
      .then((r) => r.json())) as {
      datasets: { parserName: string; coverageV1: { count: number }; differences: unknown[] }[];
      policies: {
        source_id: string;
        parser_name: string;
        dataset: string;
        policy_id: string;
        policy_version: number;
        required_parser_version: string | null;
        replaces_previous_on_complete_empty: number;
        unit_scope: string;
        snapshot_selection: number;
        updated_at_ms: number;
      }[];
    };
  const before = (await current()).datasets.find((d) => d.parserName === "smbc-direct-balance")!;
  expect(before.differences).toEqual([]);
  const artifact = () =>
    first<{ artifact_id: number }>(
      `WITH ${snapshotCtes(RELATIONS, { policy: "coverage-v1" })} SELECT artifact_id FROM current_snapshots WHERE parser_name='smbc-direct-balance'`,
    ).then((row) => row?.artifact_id);
  expect(await artifact()).toBe(300);
  // Publishing is what makes the claim count: status alone is not adoption
  // since the publication gate (docs/publication-gate.md).
  await env.DB.prepare("UPDATE parse_runs SET status='ok' WHERE id=?").bind(pending!.id).run();
  expect(await artifact()).toBe(300);
  // The writer's pointer move without its lease machinery; publicationStatements
  // itself is fenced on a live lease (docs/publication-gate.md).
  await publishParse(env.DB, pending!.id, "2026-09-08T00:00:00.000Z");
  expect(await artifact()).toBe(303);
  await env.DB.prepare(
    "UPDATE dataset_snapshot_policies SET policy_id='legacy-warning-compat-v1' WHERE parser_name='smbc-direct-balance'",
  ).run();
}, 30000);

test("the comparison route reports counts, ids and policies only", async () => {
  const response = await mf.dispatchFetch("https://pipeline.internal/snapshot-policy/compare");
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain("12345");
  expect(text).not.toContain("warnings");
  const body = JSON.parse(text) as {
    policies: {
      source_id: string;
      parser_name: string;
      dataset: string;
      policy_id: string;
      policy_version: number;
      required_parser_version: string | null;
      replaces_previous_on_complete_empty: number;
      unit_scope: string;
      snapshot_selection: number;
      updated_at_ms: number;
    }[];
    datasets: {
      sourceId: string;
      parserName: string;
      legacy: { count: number };
      coverageV1: { count: number };
    }[];
    differingDatasets: number;
  };
  expect(body.policies).toHaveLength(
    SNAPSHOT_DATASETS.length +
      EXPECTED_UNIT_POLICIES.filter((row) => row.snapshot_selection === 0).length,
  );
  expect(
    body.policies
      .filter((row) => row.snapshot_selection === 1)
      .map(({ parser_name, dataset }) => [parser_name, dataset]),
  ).toEqual(SNAPSHOT_DATASETS.map(([parserName, dataset]) => [parserName, dataset]).sort());
  expect(
    body.policies
      .filter((row) => row.snapshot_selection === 1 && row.unit_scope === "unit")
      .map((row) => row.parser_name),
  ).toEqual(
    EXPECTED_UNIT_POLICIES.filter((row) => row.snapshot_selection === 1).map(
      (row) => row.parser_name,
    ),
  );
  expect(
    body.policies.filter((row) => row.snapshot_selection !== 1 || row.unit_scope !== "run"),
  ).toEqual([...EXPECTED_UNIT_POLICIES]);
  expect(body.datasets.some((row) => row.parserName === "myjcb-jpoint-balance")).toBe(false);
  expect(body.datasets.some((row) => row.parserName === "sbi-shinsei-savings-activity")).toBe(
    false,
  );
  expect(body.datasets.find((d) => d.parserName === "smbc-direct-balance")).toMatchObject({
    sourceId: "smbc-bank",
    legacy: { count: 1 },
    coverageV1: { count: 1 },
  });
  expect(
    await mf
      .dispatchFetch("https://pipeline.internal/snapshot-policy/compare", { method: "POST" })
      .then((r) => r.status),
  ).toBe(404);
});

test("an invalid contract is a terminal parser failure that persists no rows", async () => {
  await seedArtifact(
    env,
    310,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    BALANCE,
  );
  await env.DB.prepare(
    "INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status) VALUES(310,'smbc-direct-balance','1.0.1','pending')",
  ).run();
  const broken = {
    ...smbcDirectBalance,
    version: "1.0.1",
    parse: (bytes: Uint8Array, artifact: ArtifactMeta) => {
      const result = smbcDirectBalance.parse(bytes, artifact);
      // Complete membership on a partial claim violates the domain contract.
      return {
        ...result,
        coverage: [{ ...result.coverage![0]!, completeness: "partial" as const }],
      };
    },
  };
  expect(
    await parseJob(
      env,
      {
        fetch_artifact_id: 310,
        parser_name: "smbc-direct-balance",
        parser_version: "1.0.1",
        attempts: 0,
      },
      broken,
    ),
  ).toBe("error");
  expect(
    await first<{ status: string; last_error_code: string }>(
      "SELECT status,last_error_code FROM observation_parse_jobs WHERE fetch_artifact_id=310",
    ),
  ).toEqual({ status: "failed", last_error_code: "parse_contract_invalid" });
  expect(
    await first<{ status: string; error: string }>(
      "SELECT status,error FROM parse_runs WHERE fetch_artifact_id=310",
    ),
  ).toEqual({ status: "error", error: "parse_contract_invalid" });
  expect(
    await first<{ n: number }>(
      "SELECT count(*) AS n FROM parse_coverage_claims c JOIN parse_runs p ON p.id=c.parse_run_id WHERE p.fetch_artifact_id=310",
    ),
  ).toEqual({ n: 0 });
}, 30000);
