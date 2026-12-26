// Snapshot policy ownership (design review D01, A03): the policy table seed
// must mirror the SNAPSHOT_DATASETS registry and each declared coverage or
// legacy policy. The shadow comparison must agree on the synthetic
// fixture set except where the two policies intentionally disagree.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PARSERS } from "../../../packages/parsers/src/parsers/registry.ts";
import { containerScopeKey } from "../../../packages/parsers/src/parsers/coverage.ts";
import { sbiForeignCashBalances } from "../../../packages/parsers/src/parsers/sbi-foreign-cash-balances.ts";
import {
  containerScopeKeySql,
  FOREIGN_POSITION_SNAPSHOT_VERSION,
  LEGACY_SNAPSHOT_POLICY,
  LOCAL_SNAPSHOT_RELATIONS,
  SNAPSHOT_DATASETS,
  snapshotCtes,
  snapshotPolicyComparisonSql,
  type SnapshotPolicyComparisonRow,
} from "../../../packages/parsers/src/snapshot-query.ts";
import { insertFetchRun, listArtifacts, upsertSource, type Store } from "../src/store.ts";
import { openTestStore } from "./test-store.ts";
import { currentValuations } from "../src/queries.ts";
import {
  balance,
  closeStores,
  database,
  EXPLICIT_COVERAGE,
  REPLACING_EMPTY_COVERAGE,
  facts,
  snapshot,
} from "./snapshot-fixture.ts";

afterEach(closeStores);

test("reopening upgrades the local exact-version policies and preserves an operator alternative", () => {
  const store = database();
  const versions = [
    ["sbi-foreign-cash-positions", "0.3.0", "0.3.1"],
    ["sbi-shinsei-exchange-rate", "1.0.2", "1.0.3"],
    ["prestia-bank-balances", "1.0.0", "1.0.1"],
    ["st-george-balances", "1.0.0", "1.1.0"],
  ] as const;
  for (const [parser, old] of versions)
    store.db
      .query("UPDATE dataset_snapshot_policies SET required_parser_version=? WHERE parser_name=?")
      .run(old, parser);
  const reopened = openTestStore(join(store.blobDir, ".."));
  try {
    for (const [parser, , current] of versions)
      expect(
        reopened.db
          .query(
            "SELECT required_parser_version AS version FROM dataset_snapshot_policies WHERE parser_name=?",
          )
          .get(parser),
      ).toEqual({ version: current });
    reopened.db.exec(
      "UPDATE dataset_snapshot_policies SET required_parser_version='9.0.0' WHERE parser_name='sbi-foreign-cash-positions'",
    );
  } finally {
    reopened.db.close();
  }
  const preserved = openTestStore(join(store.blobDir, ".."));
  try {
    expect(
      preserved.db
        .query(
          "SELECT required_parser_version AS version FROM dataset_snapshot_policies WHERE parser_name='sbi-foreign-cash-positions'",
        )
        .get(),
    ).toEqual({ version: "9.0.0" });
  } finally {
    preserved.db.close();
  }
});

test("the local AUD snapshot subset is exact and reopening preserves every operator field", () => {
  const expected = {
    source_id: "smbc-bank",
    dataset: "foreign-ordinary-aud-balance",
    parser_name: "smbc-foreign-ordinary-balance",
    policy_id: "coverage-v1",
    policy_version: 1,
    required_parser_version: "0.2.0",
    replaces_previous_on_complete_empty: 0,
    unit_scope: "run",
    snapshot_selection: 1,
    updated_at_ms: 1795910400000,
  };
  // A store opened before CORE 0112 holds 0096's default; reopening advances it.
  const legacy = database();
  legacy.db
    .query(
      "UPDATE dataset_snapshot_policies SET required_parser_version='0.1.2', updated_at_ms=1794268800000 WHERE parser_name='smbc-foreign-ordinary-balance'",
    )
    .run();
  legacy.db.close();
  const advanced = openTestStore(join(legacy.blobDir, ".."));
  try {
    expect(
      advanced.db
        .query(
          "SELECT * FROM dataset_snapshot_policies WHERE parser_name='smbc-foreign-ordinary-balance'",
        )
        .get(),
    ).toEqual(expected);
  } finally {
    advanced.db.close();
  }
  const overrides = {
    policy_id: "legacy-warning-compat-v1",
    policy_version: 9,
    required_parser_version: "9.0.0",
    replaces_previous_on_complete_empty: 1,
    unit_scope: "unit",
    snapshot_selection: 0,
    updated_at_ms: 42,
  };
  for (const [field, value] of Object.entries(overrides)) {
    const store = database();
    const select =
      "SELECT * FROM dataset_snapshot_policies WHERE parser_name='smbc-foreign-ordinary-balance'";
    expect(store.db.query(select).get()).toEqual(expected);
    store.db
      .query(
        `UPDATE dataset_snapshot_policies SET ${field}=? WHERE parser_name='smbc-foreign-ordinary-balance'`,
      )
      .run(value);
    const reopened = openTestStore(join(store.blobDir, ".."));
    try {
      expect(reopened.db.query(select).get()).toEqual({ ...expected, [field]: value });
    } finally {
      reopened.db.close();
    }
  }
});

interface PolicyRow {
  source_id: string;
  dataset: string;
  parser_name: string;
  policy_id: string;
  policy_version: number;
  required_parser_version: string | null;
  replaces_previous_on_complete_empty: number;
  unit_scope: string;
  snapshot_selection: number;
}
function policyRows(store: Store): PolicyRow[] {
  return store.db
    .query("SELECT * FROM dataset_snapshot_policies ORDER BY parser_name, dataset")
    .all() as PolicyRow[];
}

test("fresh and repeated local bootstrap seeds both retained-history policies after creating their table", () => {
  const store = database();
  const expected = policyRows(store).filter((row) => REPLACING_EMPTY_COVERAGE.has(row.parser_name));
  expect(expected).toHaveLength(REPLACING_EMPTY_COVERAGE.size);
  const sources: Record<string, string> = {
    "sony-bank-realised-gains": "sony-bank",
    "vpass-benefit-progress": "vpass",
  };
  for (const row of expected)
    expect(row).toMatchObject({
      source_id: sources[row.parser_name] ?? "sbi-securities",
      policy_id: "coverage-v1",
      // Seeded without a version pin, as every policy since CORE 0187.
      required_parser_version:
        row.parser_name === "vpass-benefit-progress"
          ? null
          : REPLACING_EMPTY_COVERAGE.get(row.parser_name),
      replaces_previous_on_complete_empty: 1,
      unit_scope: row.parser_name === "vpass-benefit-progress" ? "unit" : "run",
      snapshot_selection: 1,
    });
  const reopened = openTestStore(join(store.blobDir, ".."));
  try {
    expect(
      policyRows(reopened).filter((row) => REPLACING_EMPTY_COVERAGE.has(row.parser_name)),
    ).toEqual(expected);
  } finally {
    reopened.db.close();
  }
});

test("reopening repairs one missing retained-history row while preserving an operator alternative", () => {
  const store = database();
  store.db.exec(
    "UPDATE dataset_snapshot_policies SET policy_id='legacy-warning-compat-v1', required_parser_version='9.0.0', replaces_previous_on_complete_empty=0, unit_scope='unit', snapshot_selection=0, updated_at_ms=99 WHERE parser_name='sbi-income-payments'",
  );
  const alternative = policyRows(store).find((row) => row.parser_name === "sbi-income-payments")!;
  const gains = policyRows(store).find((row) => row.parser_name === "sbi-realised-gains")!;
  store.db.exec("DELETE FROM dataset_snapshot_policies WHERE parser_name='sbi-realised-gains'");
  const reopened = openTestStore(join(store.blobDir, ".."));
  try {
    expect(policyRows(reopened).find((row) => row.parser_name === "sbi-income-payments")).toEqual(
      alternative,
    );
    expect(policyRows(reopened).find((row) => row.parser_name === "sbi-realised-gains")).toEqual(
      gains,
    );
  } finally {
    reopened.db.close();
  }
  const again = openTestStore(join(store.blobDir, ".."));
  try {
    expect(policyRows(again).find((row) => row.parser_name === "sbi-income-payments")).toEqual(
      alternative,
    );
  } finally {
    again.db.close();
  }
});

for (const [parser, version] of REPLACING_EMPTY_COVERAGE) {
  test(`${parser} requires complete coverage and replaces previous history on verified complete empty`, () => {
    const store = database();
    const policy = policyRows(store).find((row) => row.parser_name === parser)!;
    const base = {
      parser,
      parserVersion: version,
      source: policy.source_id,
      dataset: policy.dataset,
    };
    snapshot(store, { ...base, observations: facts(parser, "CLAIMLESS") });
    expect(currentValuations(store)).toEqual([]);
    snapshot(store, {
      ...base,
      time: "2026-09-02T00:00:00Z",
      observations: facts(parser, "OLD"),
      coverage: {},
    });
    expect(currentValuations(store)).toHaveLength(1);
    snapshot(store, {
      ...base,
      time: "2026-09-03T00:00:00Z",
      observations: [],
      coverage: {
        completeness: "partial",
        membershipComplete: false,
        failureCause: "container_unreadable",
        absenceMeaning: "not-observed",
      },
    });
    expect(currentValuations(store)).toHaveLength(1);
    snapshot(store, { ...base, time: "2026-09-04T00:00:00Z", observations: [], coverage: {} });
    expect(currentValuations(store)).toEqual([]);
    expect(store.db.query("SELECT COUNT(*) AS n FROM parse_runs").get()).toEqual({ n: 4 });
  });
}

describe("dataset_snapshot_policies seed", () => {
  test("mirrors SNAPSHOT_DATASETS exactly, so a new snapshot parser without a policy row fails CI", () => {
    const rows = policyRows(database());
    // Only rows that select snapshots are the registry; a row with
    // `snapshot_selection = 0` carries an eligibility policy for a dataset that
    // is not a container snapshot dataset (D13/PR-14).
    const seeded = rows
      .filter((row) => row.snapshot_selection === 1)
      .map((row) => [row.parser_name, row.dataset] as const)
      .sort();
    const registry = [...SNAPSHOT_DATASETS].sort();
    expect(seeded).toEqual(registry);
    for (const [parser] of SNAPSHOT_DATASETS)
      expect(
        PARSERS.some((candidate) => candidate.name === parser),
        parser,
      ).toBe(true);
    // The migration file itself, not only the applied table, names every row.
    const sql =
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0025_parse_coverage.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0046_st_george_balance_snapshot.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0053_price_promotion.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0066_prestia_bank_snapshot_schedule.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0089_sony_realised_gains_snapshot.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0091_moneyforward_detail_balance_snapshots.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0092_vpass_credit_snapshots.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0093_sbi_income_complete_containers.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0094_myjcb_jpoint_history.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0159_jmb_mileage_balance.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0158_merpay_points_balance.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0157_mercari_sales_history.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0156_mufg_card_observations.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0155_moppy_balance.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0154_ponta_balance.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0153_wester_points_balance.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0152_yodobashi_balance.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0146_d_point_observations.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0163_smart_ex_points.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0184_sumishin_sbi_bank.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0190_vpass_benefit_progress.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0133_epos_snapshot_policies.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0135_recruit_point_balances.sql",
        ),
        "utf8",
      ) +
      readFileSync(
        join(
          import.meta.dir,
          "../../../packages/storage-d1/migrations/core/0096_smbc_foreign_ordinary_unit_eligibility.sql",
        ),
        "utf8",
      );
    for (const [parser, dataset] of SNAPSHOT_DATASETS) {
      expect(sql).toContain("'" + dataset + "'");
      expect(sql).toContain("'" + parser + "'");
    }
  });

  test("legacy datasets retain their policies and the St.George and FX board parsers use explicit coverage", () => {
    for (const row of policyRows(database()).filter((row) => row.snapshot_selection === 1)) {
      const stGeorge = row.parser_name === "st-george-balances";
      const prestia = row.parser_name === "prestia-bank-balances";
      const smbcAud = row.parser_name === "smbc-foreign-ordinary-balance";
      const nonemptyOnly = EXPLICIT_COVERAGE.has(row.parser_name);
      const explicit = nonemptyOnly || REPLACING_EMPTY_COVERAGE.has(row.parser_name);
      expect(row.policy_id).toBe(explicit ? "coverage-v1" : LEGACY_SNAPSHOT_POLICY);
      expect(row.policy_version).toBe(1);
      // Only explicitly enabled independent snapshot families use unit scope.
      expect(row.unit_scope).toBe(
        [
          "vpass-credit-snapshot",
          "vpass-benefit-progress",
          "myjcb-jpoint-history",
          "d-point-balance",
          "jal-mileage-bank-miles-balance",
          "smart-ex-points-balance",
          "sumishin-sbi-bank-balance",
          "epos-monthly-usage",
          "epos-payments",
          "mufg-card-billing-overview",
          "mufg-card-confirmed-usage",
          "epos-points",
          "epos-prepaid-balance",
        ].includes(row.parser_name)
          ? "unit"
          : "run",
      );
      expect(row.snapshot_selection).toBe(1);
      expect(row.replaces_previous_on_complete_empty).toBe(nonemptyOnly ? 0 : 1);
      expect(row.required_parser_version).toBe(
        row.parser_name === "sbi-foreign-cash-positions"
          ? FOREIGN_POSITION_SNAPSHOT_VERSION
          : row.parser_name === "vpass-benefit-progress"
            ? null
            : (EXPLICIT_COVERAGE.get(row.parser_name) ??
              REPLACING_EMPTY_COVERAGE.get(row.parser_name) ??
              null),
      );
      // The declared owner source is the one the parser accepts.
      const parser = PARSERS.find((candidate) => candidate.name === row.parser_name)!;
      expect(
        parser.accepts({
          id: 1,
          sourceId: row.source_id,
          runStatus: "success",
          runFailureCount: 0,
          dataset: row.dataset,
          url: null,
          mime:
            prestia || row.parser_name === "moneyforward-detail-balances"
              ? "text/html"
              : "application/json",
          fetchedAt: "2026-09-07T00:00:00.000Z",
          sha256: "0".repeat(64),
          artifactKey: prestia
            ? "balance.html"
            : stGeorge
              ? "account-snapshot.json"
              : smbcAud
                ? "foreign-ordinary-aud/balance.json"
                : "balance.normalized.json",
          ...(prestia ? { fetchUnitKey: "balance-summary" } : {}),
          ...(smbcAud ? { fetchUnitKey: "foreign-ordinary-aud-balance" } : {}),
        }),
        row.parser_name,
      ).toBe(true);
    }
  });

  // On-disk SQLite (a disposable store, test-store.ts): a full schema per
  // store, then every snapshot parser over it. Slower on a loaded CI runner,
  // where bun's 5s default reads the wait as a failure (#162 did the same for
  // the two heaviest store tests). An explicit budget, no changed assertion.
  test("the SQL scope key equals the claim scope key written by parsers", () => {
    const store = database();
    const base = { parser: "sbi-vc-cash-balances", dataset: "cash-balances" };
    snapshot(store, { ...base, observations: [] });
    snapshot(store, { ...base, unit: "card-a", observations: [] });
    const artifacts = listArtifacts(store);
    const keys = store.db
      .query(
        `SELECT ${containerScopeKeySql("fa")} AS scope_key FROM fetch_artifacts fa ORDER BY fa.id`,
      )
      .all() as { scope_key: string }[];
    expect(keys.map((row) => row.scope_key)).toEqual(artifacts.map(containerScopeKey));
    expect(keys[1]?.scope_key).toBe("synthetic-source/cash-balances/unit=card-a");
  }, 30_000);
});

function compare(store: Store): SnapshotPolicyComparisonRow[] {
  return store.db
    .query(snapshotPolicyComparisonSql(LOCAL_SNAPSHOT_RELATIONS))
    .all() as SnapshotPolicyComparisonRow[];
}
const differing = (rows: SnapshotPolicyComparisonRow[]) =>
  rows.filter((row) => row.legacy_artifact_id !== row.coverage_artifact_id);

describe("shadow comparison of legacy-warning-compat-v1 and coverage-v1", () => {
  test("agrees on every synthetic dataset when converted parsers claim what the adapter inferred", () => {
    const store = database();
    for (const [parser, dataset] of SNAPSHOT_DATASETS) {
      snapshot(store, { parser, dataset, observations: facts(parser, "OLD"), coverage: {} });
      snapshot(store, { parser, dataset, observations: facts(parser, "NEW"), coverage: {} });
      // St.George has no verified empty portfolio state and the FX board is
      // never empty, so neither replaces membership from an empty projection.
      if (!EXPLICIT_COVERAGE.has(parser))
        snapshot(store, { parser, dataset, unit: "u", observations: [], coverage: {} });
    }
    // Harmless warnings on the tolerant parsers: both policies keep the parse.
    const foreign = { parser: sbiForeignCashBalances.name, dataset: "foreign-cash-balances" };
    // The claim's scope key comes from the artifact the parser is given.
    const meta = listArtifacts(store).find(
      (artifact) => artifact.dataset === foreign.dataset && artifact.fetchUnitKey === null,
    )!;
    const parsed = sbiForeignCashBalances.parse(
      new TextEncoder().encode(
        JSON.stringify({
          listForeignScheduleCashBalances: {
            foreignCashBalances: [
              {
                currencyCashBalances: [
                  {
                    currencyCode: "USD",
                    foreignScheduleCashBalances: [
                      { daysLater: 0, keepCash: "1.001", totalBalance: "2" },
                    ],
                  },
                ],
              },
            ],
          },
        }),
      ),
      meta,
    );
    snapshot(store, {
      ...foreign,
      time: "2026-09-03T00:00:00.000Z",
      observations: parsed.observations,
      warnings: parsed.warnings,
      issues: parsed.issues!,
      coverage: parsed.coverage![0]!,
    });
    const rows = compare(store);
    expect(rows.length).toBe(SNAPSHOT_DATASETS.length * 2 - EXPLICIT_COVERAGE.size);
    expect(differing(rows)).toEqual([]);
    expect(rows.every((row) => row.legacy_artifact_id !== null)).toBe(true);
  }, 30_000);

  // Same shape and the same reason: several stores, each with the full schema
  // applied and both snapshot policies evaluated over it.
  test("lists exactly the intended corrections where the policies disagree", () => {
    const store = database();
    const foreign = { parser: sbiForeignCashBalances.name, dataset: "foreign-cash-balances" };
    // Both agree on the baseline.
    const baseline = snapshot(store, { ...foreign, observations: [balance("OLD")], coverage: {} });
    // Correction 1: a reworded (translated) warning on a complete container.
    // The adapter cannot read the text and falls back to the older snapshot;
    // coverage-v1 adopts the newer complete snapshot.
    const reworded = snapshot(store, {
      ...foreign,
      time: "2026-09-02T00:00:00.000Z",
      observations: [balance("NEW")],
      warnings: ["json:$.x: 未対応フィールドは extra に保持"],
      coverage: {},
    });
    // Correction 2: allow-listed warning text on a parse whose claim says the
    // container is partial. The adapter adopts it; coverage-v1 refuses.
    const positions = { parser: "sbi-foreign-cash-positions", dataset: "foreign-cash-positions" };
    const complete = snapshot(store, {
      ...positions,
      observations: [balance("COMPLETE")],
      coverage: {},
    });
    const partial = snapshot(store, {
      ...positions,
      time: "2026-09-02T00:00:00.000Z",
      observations: [],
      warnings: ["json:$.x: evaluation_amount 1.5 has no exact JPY minor-unit form; kept as text"],
      coverage: {
        completeness: "partial",
        membershipComplete: false,
        failureCause: "container_unreadable",
        absenceMeaning: "not-observed",
      },
    });
    expect(differing(compare(store))).toEqual([
      {
        source_id: "synthetic-source",
        parser_name: foreign.parser,
        dataset: foreign.dataset,
        fetch_unit_key: null,
        legacy_artifact_id: baseline.artifactId,
        coverage_artifact_id: reworded.artifactId,
      },
      {
        source_id: "synthetic-source",
        parser_name: positions.parser,
        dataset: positions.dataset,
        fetch_unit_key: null,
        legacy_artifact_id: partial.artifactId,
        coverage_artifact_id: complete.artifactId,
      },
    ]);
    // The comparison is independent of which policy the table activates.
    store.db.query("UPDATE dataset_snapshot_policies SET policy_id = 'coverage-v1'").run();
    expect(differing(compare(store))).toHaveLength(2);
  }, 30_000);
});

// D13/PR-14: an eligibility-only policy row. MyJCB's cards are independent
// fetch units, but MyJCB's current-statement selection lives in the per-source
// multi-page contract in queries.ts, not in SNAPSHOT_DATASETS. A row with
// `snapshot_selection = 0` must therefore grant the unit scope without turning
// the dataset into a container-snapshot dataset.
describe("eligibility-only policy rows", () => {
  const MYJCB = {
    source: "myjcb",
    dataset: "credit-ledger",
    parser: "myjcb-credit-ledger",
  } as const;

  function enable(store: Store): void {
    store.db
      .query(
        `INSERT OR IGNORE INTO dataset_snapshot_policies
           (source_id, dataset, parser_name, policy_id, unit_scope, snapshot_selection, updated_at_ms)
         VALUES (?1, ?2, ?3, 'legacy-warning-compat-v1', 'unit', 0, 1)`,
      )
      .run(MYJCB.source, MYJCB.dataset, MYJCB.parser);
  }

  test("grants the unit scope to the proven card and to nothing else", () => {
    const store = database();
    upsertSource(store, { id: MYJCB.source, provider: "Synthetic", ingestion: "collector-r2" });
    const runId = insertFetchRun(store, {
      sourceId: MYJCB.source,
      externalRunId: "myjcb-partial",
      tool: "synthetic-query-test",
      startedAt: "2026-09-05T00:00:00.000Z",
      completedAt: "2026-09-05T00:00:00.000Z",
      status: "partial",
      failureCount: 1,
    });
    for (const [card, outcome] of [
      ["card-a", "success"],
      ["card-b", "failed"],
    ] as const)
      snapshot(store, {
        ...MYJCB,
        runId,
        unit: card,
        unitOutcome: outcome,
        parseStatus: "missing",
        observations: [],
      });
    // Explicit rollback reproduces the prior run-scoped behavior.
    store.db
      .query("DELETE FROM dataset_snapshot_policies WHERE parser_name=? AND dataset=?")
      .run(MYJCB.parser, MYJCB.dataset);
    // Before the row: no artifact of the partial run is admitted.
    expect(listArtifacts(store).map((a) => a.unitScopeEligibility)).toEqual([null, null]);
    enable(store);
    expect(listArtifacts(store).map((a) => a.unitScopeEligibility)).toEqual([
      "unit-independent-v1",
      null,
    ]);
  });

  test("does not make the dataset a container-snapshot dataset", () => {
    const store = database();
    enable(store);
    const registry = store.db
      .query(
        `WITH ${snapshotCtes(LOCAL_SNAPSHOT_RELATIONS)}
         SELECT parser_name FROM snapshot_policies ORDER BY parser_name`,
      )
      .all() as { parser_name: string }[];
    expect(registry.map((row) => row.parser_name)).not.toContain(MYJCB.parser);
    expect(registry).toHaveLength(SNAPSHOT_DATASETS.length);
    // The shadow comparison is unchanged too: it reads the same CTEs.
    expect(compare(store)).toEqual([]);
  });
});

test("MyJCB credit eligibility seeds exactly four datasets and repairs missing rows without replacing operator choices", () => {
  const store = database();
  const expected = [
    ["myjcb-credit-ledger", "credit-ledger"],
    ["myjcb-credit-past-month-balances", "credit-past-months"],
    ["myjcb-credit-statement-total", "credit-detail"],
    ["myjcb-skip-payment-schedule", "credit-schedule"],
  ];
  const seeded = policyRows(store).filter(
    (row) =>
      row.snapshot_selection === 0 &&
      row.source_id === "myjcb" &&
      row.parser_name !== "myjcb-statement-document-metadata",
  );
  expect(seeded.map((row) => [row.parser_name, row.dataset])).toEqual(expected);
  for (const row of seeded)
    expect(row).toMatchObject({
      source_id: "myjcb",
      unit_scope: "unit",
      policy_id: "legacy-warning-compat-v1",
      required_parser_version: null,
      replaces_previous_on_complete_empty: 1,
    });
  store.db.exec(
    "UPDATE dataset_snapshot_policies SET unit_scope='run', required_parser_version='9.0.0' WHERE parser_name IN ('myjcb-credit-ledger','myjcb-jpoint-history')",
  );
  store.db.exec(
    "DELETE FROM dataset_snapshot_policies WHERE parser_name='myjcb-credit-statement-total'",
  );
  for (let count = 0; count < 2; count++) {
    const reopened = openTestStore(join(store.blobDir, ".."));
    try {
      expect(
        policyRows(reopened)
          .filter(
            (row) =>
              row.snapshot_selection === 0 &&
              row.source_id === "myjcb" &&
              row.parser_name !== "myjcb-statement-document-metadata",
          )
          .map((row) => [row.parser_name, row.dataset]),
      ).toEqual(expected);
      for (const parser of ["myjcb-credit-ledger", "myjcb-jpoint-history"])
        expect(
          reopened.db
            .query(
              "SELECT unit_scope,required_parser_version FROM dataset_snapshot_policies WHERE parser_name=?",
            )
            .get(parser),
        ).toEqual({ unit_scope: "run", required_parser_version: "9.0.0" });
    } finally {
      reopened.db.close();
    }
  }
});

test("reopening installs Sony policies once and preserves explicit operator alternatives", () => {
  const store = database();
  const sony = () =>
    store.db
      .query(
        "SELECT parser_name,policy_id,required_parser_version,unit_scope,snapshot_selection,replaces_previous_on_complete_empty FROM dataset_snapshot_policies WHERE source_id='sony-bank' AND parser_name IN ('sony-bank-realised-gains','sony-bank-document-metadata') ORDER BY parser_name",
      )
      .all();
  expect(sony()).toEqual([
    {
      parser_name: "sony-bank-document-metadata",
      policy_id: "coverage-v1",
      required_parser_version: "1.0.0",
      unit_scope: "unit",
      snapshot_selection: 0,
      replaces_previous_on_complete_empty: 1,
    },
    {
      parser_name: "sony-bank-realised-gains",
      policy_id: "coverage-v1",
      required_parser_version: "1.0.0",
      unit_scope: "run",
      snapshot_selection: 1,
      replaces_previous_on_complete_empty: 1,
    },
  ]);
  store.db.exec(
    "UPDATE dataset_snapshot_policies SET required_parser_version='9.0.0' WHERE parser_name='sony-bank-realised-gains'; UPDATE dataset_snapshot_policies SET unit_scope='run' WHERE parser_name='sony-bank-document-metadata'",
  );
  const reopened = openTestStore(join(store.blobDir, ".."));
  try {
    expect(
      reopened.db
        .query(
          "SELECT required_parser_version FROM dataset_snapshot_policies WHERE parser_name='sony-bank-realised-gains'",
        )
        .get(),
    ).toEqual({ required_parser_version: "9.0.0" });
    expect(
      reopened.db
        .query(
          "SELECT unit_scope,snapshot_selection FROM dataset_snapshot_policies WHERE parser_name='sony-bank-document-metadata'",
        )
        .get(),
    ).toEqual({ unit_scope: "run", snapshot_selection: 0 });
  } finally {
    reopened.db.close();
  }
});

test("local document policy repair preserves every operator alternative", () => {
  const store = database();
  const read = (current: Store) =>
    current.db
      .query(
        "SELECT dataset,unit_scope,required_parser_version,snapshot_selection,replaces_previous_on_complete_empty FROM dataset_snapshot_policies WHERE parser_name='myjcb-statement-document-metadata' ORDER BY dataset",
      )
      .all();
  expect(read(store)).toEqual(
    ["credit-csv", "credit-ofx", "credit-pdf"].map((dataset) => ({
      dataset,
      unit_scope: "unit",
      required_parser_version: "1.0.2",
      snapshot_selection: 0,
      replaces_previous_on_complete_empty: 0,
    })),
  );
  store.db.exec(
    "UPDATE dataset_snapshot_policies SET unit_scope='run',required_parser_version='9.0.0' WHERE parser_name='myjcb-statement-document-metadata' AND dataset='credit-csv'",
  );
  store.db.exec(
    "DELETE FROM dataset_snapshot_policies WHERE parser_name='myjcb-statement-document-metadata' AND dataset='credit-pdf'",
  );
  const reopened = openTestStore(join(store.blobDir, ".."));
  try {
    expect(read(reopened)).toEqual(
      ["credit-csv", "credit-ofx", "credit-pdf"].map((dataset) => ({
        dataset,
        unit_scope: dataset === "credit-csv" ? "run" : "unit",
        required_parser_version: dataset === "credit-csv" ? "9.0.0" : "1.0.2",
        snapshot_selection: 0,
        replaces_previous_on_complete_empty: 0,
      })),
    );
  } finally {
    reopened.db.close();
  }
});

test("EPOS rolling history admits a successful unit without replacing older months", () => {
  const store = database();
  const policies = policyRows(store).filter((row) => row.source_id === "epos");
  expect(policies).toHaveLength(5);
  expect(policies.filter((row) => row.snapshot_selection === 0)).toMatchObject([
    {
      parser_name: "epos-payment-history",
      dataset: "payment-history",
      unit_scope: "unit",
      required_parser_version: null,
    },
  ]);
  store.db.exec(
    "UPDATE dataset_snapshot_policies SET required_parser_version='9.0.0' WHERE parser_name='epos-monthly-usage'",
  );
  store.db.exec("DELETE FROM dataset_snapshot_policies WHERE parser_name='epos-payments'");
  const reopened = openTestStore(join(store.blobDir, ".."));
  try {
    const repaired = policyRows(reopened).filter((row) => row.source_id === "epos");
    expect(repaired).toHaveLength(5);
    expect(
      repaired.find((row) => row.parser_name === "epos-monthly-usage")?.required_parser_version,
    ).toBe("9.0.0");
  } finally {
    reopened.db.close();
  }
});

test("d POINT history stays outside balance snapshot membership", () => {
  const store = database();
  expect(policyRows(store).filter((row) => row.source_id === "d-point")).toMatchObject([
    {
      parser_name: "d-point-balance",
      dataset: "balance",
      unit_scope: "unit",
      snapshot_selection: 1,
      required_parser_version: "1.0.0",
      replaces_previous_on_complete_empty: 0,
    },
    {
      parser_name: "d-point-history",
      dataset: "history",
      unit_scope: "unit",
      snapshot_selection: 0,
      required_parser_version: null,
      replaces_previous_on_complete_empty: 0,
    },
  ]);
});

test("the Mercari sales window never replaces a previous snapshot", () => {
  const store = database();
  expect(
    policyRows(store).filter((row) => row.parser_name === "mercari-sales-history"),
  ).toMatchObject([
    {
      source_id: "mercari-family",
      dataset: "sales-history",
      unit_scope: "unit",
      snapshot_selection: 0,
      required_parser_version: null,
      replaces_previous_on_complete_empty: 0,
    },
  ]);
});

test("only the Merpay points run can replace its complete snapshot in the shared source", () => {
  const store = database();
  expect(
    policyRows(store)
      .filter((row) => row.source_id === "mercari-family")
      .sort((a, b) => a.dataset.localeCompare(b.dataset)),
  ).toMatchObject([
    {
      parser_name: "merpay-points-balance",
      dataset: "points-balance",
      unit_scope: "run",
      snapshot_selection: 1,
      required_parser_version: "1.0.0",
      replaces_previous_on_complete_empty: 0,
    },
    {
      parser_name: "mercari-sales-history",
      dataset: "sales-history",
      unit_scope: "unit",
      snapshot_selection: 0,
      required_parser_version: null,
      replaces_previous_on_complete_empty: 0,
    },
  ]);
});
