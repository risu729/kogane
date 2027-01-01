import { Database } from "bun:sqlite";
import { migratedDatabase } from "./schema-template";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  LOCAL_SNAPSHOT_RELATIONS,
  SNAPSHOT_CTES,
  SNAPSHOT_DATASETS,
  snapshotCtes,
} from "../../../packages/parsers/src/snapshot-query";
import {
  activeStateProjection,
  CANDIDATE_LIMIT,
  completeSnapshotCandidates,
  createD1ObservationReader,
  createObservationReader,
  economicallySummable,
  evidenceExists,
  type LatestBalanceCandidateRow,
  latestBalanceCandidateSets,
  legacyPublishedParses,
  type ObservationReader,
  PAGE_LIMIT,
  parseWarnings,
  publishedParses,
  readLatestBalanceCandidates,
  recordedParses,
  ResultLimitExceededError,
  scopePredicates,
  snapshotAdoptable,
  snapshotPolicyComparison,
  type SqlExecutor,
  successfulFetchRuns,
  unitParseable,
  visibleEvidence,
} from "../src/index";
import * as sql from "../src/sql";
import { beforeVpassSlotStart } from "./captures-before-index";

const D_POINT_UNIT_POLICIES = ["balance", "history"].map((dataset) => ({
  source_id: "d-point",
  parser_name: "d-point-" + dataset,
  dataset,
  unit_scope: "unit",
  snapshot_selection: dataset === "balance" ? 1 : 0,
}));

const JMB_UNIT_POLICIES = ["miles-activity", "miles-balance"].map((dataset) => ({
  source_id: "jal",
  parser_name: "jal-mileage-bank-" + dataset,
  dataset,
  unit_scope: "unit",
  snapshot_selection: dataset === "miles-balance" ? 1 : 0,
}));

const WESTER_UNIT_POLICIES = ["points-balance", "points-history"].map((dataset) => ({
  source_id: "wester",
  parser_name: "wester-" + dataset,
  dataset,
  unit_scope: "unit",
  snapshot_selection: dataset === "points-balance" ? 1 : 0,
}));

const SUMISHIN_SBI_UNIT_POLICIES = (["activity", "balance"] as const).map((dataset) => ({
  source_id: "sumishin-sbi-bank",
  parser_name: "sumishin-sbi-bank-" + dataset,
  dataset,
  unit_scope: "unit",
  snapshot_selection: dataset === "balance" ? 1 : 0,
}));

const SMART_EX_UNIT_POLICIES = ["points-balance", "points-history", "usage-history"].map(
  (dataset) => ({
    source_id: "smart-ex",
    parser_name: "smart-ex-" + dataset,
    dataset,
    unit_scope: "unit",
    snapshot_selection: dataset === "points-balance" ? 1 : 0,
  }),
);

/** The rolling EPOS payment history carries eligibility only. */
const EPOS_UNIT_POLICIES = [
  "monthly-usage",
  "payment-history",
  "payments",
  "points",
  "prepaid-balance",
].map((dataset) => ({
  source_id: "epos",
  parser_name: "epos-" + dataset,
  dataset,
  unit_scope: "unit",
  snapshot_selection: dataset === "payment-history" ? 0 : 1,
}));

/** The bounded classic SBI VC datasets retain snapshot selection independently. */
const SBI_VC_UNIT_POLICIES = [
  ...(
    [
      ["sbi-vc-account-margin", "account-margin"],
      ["sbi-vc-cash-balances", "cash-balances"],
      ["sbi-vc-position-summary", "position-summary"],
    ] as const
  ).map(([parser_name, dataset]) => ({
    source_id: "sbi-vc-trade",
    parser_name,
    dataset,
    unit_scope: "unit",
    snapshot_selection: 1,
  })),
  {
    source_id: "sbi-vc-trade",
    parser_name: "sbi-vc-executions",
    dataset: "executions-recent-page-0001",
    unit_scope: "unit",
    snapshot_selection: 0,
  },
  ...Array.from({ length: 100 }, (_, index) => String(index + 1).padStart(4, "0")).flatMap(
    (suffix) => [
      {
        source_id: "sbi-vc-trade",
        parser_name: "sbi-vc-executions",
        dataset: `executions-historical-page-${suffix}`,
        unit_scope: "unit",
        snapshot_selection: 0,
      },
      {
        source_id: "sbi-vc-trade",
        parser_name: "sbi-vc-cashflows",
        dataset: `cashflows-historical-page-${suffix}`,
        unit_scope: "unit",
        snapshot_selection: 0,
      },
    ],
  ),
  ...(["monthly-report-pdf", "pnl-data-zip"] as const).map((dataset) => ({
    source_id: "sbi-vc-trade",
    parser_name: "sbi-vc-document-metadata",
    dataset,
    unit_scope: "unit",
    snapshot_selection: 0,
  })),
].sort((left, right) =>
  `${left.parser_name}:${left.dataset}`.localeCompare(`${right.parser_name}:${right.dataset}`),
);

/** The four closed SMBC default unit opt-ins added by CORE 0096. */
const SMBC_UNIT_POLICIES = [
  ["smbc-direct-balance", "balance-normalized", 1],
  ["smbc-direct-transactions", "transactions-normalized", 0],
  ["smbc-foreign-ordinary-balance", "foreign-ordinary-aud-balance", 1],
  ["smbc-foreign-ordinary-history", "foreign-ordinary-aud-history", 0],
] as const;
const smbcUnitPolicies = SMBC_UNIT_POLICIES.map(([parser_name, dataset, snapshot_selection]) => ({
  source_id: "smbc-bank",
  parser_name,
  dataset,
  unit_scope: "unit",
  snapshot_selection,
}));

/** The three evidence-only MyJCB document opt-ins introduced by CORE 0101. */
const myJcbDocumentUnitPolicies = (["credit-csv", "credit-ofx", "credit-pdf"] as const).map(
  (dataset) => ({
    source_id: "myjcb",
    parser_name: "myjcb-statement-document-metadata",
    dataset,
    unit_scope: "unit",
    snapshot_selection: 0,
  }),
);

/** The eleven closed SBI unit policies introduced by CORE 0100. */
// Migration 0121: PRESTIA activity units and the balance unit beside them.
const prestiaUnitPolicies = [
  {
    source_id: "prestia",
    parser_name: "prestia-bank-activity",
    dataset: "prestia-bank-activity-html",
    unit_scope: "unit",
    snapshot_selection: 0,
  },
  {
    source_id: "prestia",
    parser_name: "prestia-bank-balances",
    dataset: "prestia-bank-balance-html",
    unit_scope: "unit",
    snapshot_selection: 1,
  },
  // Migration 0166: each statement PDF is its own unit.
  {
    source_id: "prestia",
    parser_name: "prestia-bank-statement",
    dataset: "prestia-bank-statement-pdf",
    unit_scope: "unit",
    snapshot_selection: 0,
  },
];
const sbiUnitPolicies = (
  [
    ["account-assets-current", 1],
    ["account-assets-history", 0],
    ["domestic-cash-positions", 1],
    ["domestic-trade-records", 0],
    ["foreign-cash-balances", 1],
    ["foreign-cash-history", 0],
    ["foreign-cash-positions", 1],
    ["foreign-trade-records", 0],
    ["income-payments", 1],
    ["realised-gains", 1],
    ["yen-detail-history", 0],
  ] as const
).map(([dataset, snapshot_selection]) => ({
  source_id: "sbi-securities",
  parser_name: `sbi-${dataset}`,
  dataset,
  unit_scope: "unit",
  snapshot_selection,
}));

function compareUnitPolicies(
  left: { parser_name: string; dataset: string },
  right: { parser_name: string; dataset: string },
): number {
  return left.parser_name < right.parser_name
    ? -1
    : left.parser_name > right.parser_name
      ? 1
      : left.dataset < right.dataset
        ? -1
        : left.dataset > right.dataset
          ? 1
          : 0;
}

// The first build of the migrated template runs every CORE migration; pay it
// here under its own budget, not inside whichever test first asks for a copy
// (see ./schema-template).
beforeAll(() => {
  migratedDatabase().close();
}, 60_000);

/** A second implementation of the executor contract: the reader is not tied to D1. */
function sqliteExecutor(db: Database): SqlExecutor {
  return {
    all: async <T>(text: string, args: readonly unknown[]) =>
      db.query(text).all(...(args as never[])) as T[],
    first: async <T>(text: string, args: readonly unknown[]) =>
      (db.query(text).get(...(args as never[])) as T | null) ?? null,
  };
}

const NO_FILTER = { offset: 0 } as const;
const FULL_TRANSACTION_SCOPE = {
  source: "s",
  account: "a",
  from: "2026-01-01",
  to: "2026-12-31",
  q: "parse_runs",
  offset: 5,
} as const;

/** Every read the API can run, with every accepted scope key exercised. */
function everyRead(reader: ObservationReader): Promise<unknown>[] {
  return [
    reader.overview(),
    reader.unitUpdates(),
    reader.parsingHealth(),
    reader.globalPassEmptyMonths(),
    reader.fetchRunCounts(["s", "sony-bank"]),
    reader.sourceParseRuns(["s", "sony-bank"]),
    reader.listTransactions(NO_FILTER),
    reader.listTransactions(FULL_TRANSACTION_SCOPE),
    reader.listLatestBalances({ ...NO_FILTER, limit: CANDIDATE_LIMIT }),
    reader.listLatestBalances({
      source: "s",
      account: "a",
      instrument: "JPY",
      metric: "cash",
      measureView: "summaries",
      offset: 0,
      limit: PAGE_LIMIT,
    }),
    reader.listLatestBalances({ measureView: "balances", offset: 0, limit: PAGE_LIMIT }),
    reader.listBalanceHistory(NO_FILTER),
    reader.listBalanceHistory({
      source: "s",
      account: "a",
      instrument: "JPY",
      metric: "cash",
      measureView: "balances",
      offset: 500,
    }),
    reader.listPositions(NO_FILTER),
    reader.listPositions({ source: "s", account: "a", offset: 0 }),
    reader.listArtifacts({ before: Number.MAX_SAFE_INTEGER }),
    reader.listArtifacts({ before: 10, source: "s" }),
    reader.filterOptions({ kind: "transactions" }),
    reader.filterOptions({ kind: "positions" }),
    reader.filterOptions({ kind: "artifacts" }),
    reader.filterOptions({ kind: "balances" }),
    reader.filterOptions({ kind: "balances", measureView: "balances" }),
    reader.filterOptions({ kind: "balances", measureView: "summaries" }),
    reader.getArtifact(1),
    reader.getObservation({ kind: "transaction", id: 1 }),
    reader.getObservation({ kind: "balance", id: 1 }),
    reader.getObservation({ kind: "position", id: 1 }),
    reader.getObservation({ kind: "valuation", id: 1 }),
    reader.getRawDownload({ sha256: "a".repeat(64) }),
    reader.countedSources(),
    reader.contextRecords(),
  ];
}

describe("read model over the production schema", () => {
  test("every read compiles against the migrated views and is empty on an empty store", async () => {
    const reader = createObservationReader(sqliteExecutor(migratedDatabase()));
    const results = await Promise.all(everyRead(reader));
    const context = results.pop();
    const countedSources = results.pop();
    const [overview, unitUpdates, health, emptyMonths, ...rest] = results as [
      {
        counts: { table: string; rows: number }[];
        sources: { id: string }[];
        parseRuns: unknown[];
        unitUpdates?: unknown;
      },
      unknown[],
      { pending: number; running: number; failed: number },
      unknown,
      ...unknown[],
    ];
    // D13: no dataset is seeded on the unit scope, so there is no partial
    // update to report and `overview` omits the key entirely.
    expect(unitUpdates).toEqual([]);
    expect(Object.hasOwn(overview, "unitUpdates")).toBe(false);
    expect(overview.counts.map((count) => count.table)).toEqual([
      "sources",
      "fetch_runs",
      "raw_objects",
      "fetch_artifacts",
      "parse_runs",
      "transaction_observations",
      "balance_observations",
      "position_observations",
      "valuation_observations",
    ]);
    // The registry migration seeds sources; every other visible relation is empty.
    expect(overview.counts.filter((count) => count.table !== "sources")).toEqual(
      overview.counts
        .filter((count) => count.table !== "sources")
        .map((count) => ({ ...count, rows: 0 })),
    );
    expect(overview.sources.length).toBe(overview.counts[0]!.rows);
    expect(countedSources).toEqual(overview.sources);
    expect(context).toEqual({
      sources: overview.sources.map(({ id }) => ({ id })),
      parseRuns: overview.parseRuns,
    });
    expect(health).toEqual({ pending: 0, running: 0, failed: 0 });
    expect(emptyMonths).toEqual({ months: [], truncated: false });
    for (const result of rest) {
      if (Array.isArray(result)) expect(result).toEqual([]);
      else if (result && typeof result === "object")
        expect(result).toEqual({ sources: [], accounts: [], instruments: [], metrics: [] });
      else expect(result).toBeUndefined();
    }
  });

  test("the reader works over a plain D1-shaped binding", async () => {
    const db = migratedDatabase();
    const calls: string[] = [];
    const reader = createD1ObservationReader({
      prepare(text) {
        calls.push(text);
        return {
          bind(...values) {
            return {
              all: async () => ({ results: db.query(text).all(...(values as never[])) }),
              first: async () => db.query(text).get(...(values as never[])),
            };
          },
        };
      },
    });
    expect(await reader.listArtifacts({ before: Number.MAX_SAFE_INTEGER })).toEqual([]);
    expect(await reader.getRawDownload({ sha256: "b".repeat(64) })).toBeUndefined();
    expect(calls[0]).toMatch(/^SELECT \* FROM \(SELECT a\.id, a\.source_id/);
    expect(calls[0]).toMatch(/LIMIT 5001$/);
    calls.length = 0;
    await reader.contextRecords();
    // The whole cost of opening a context: a statement added here is paid by
    // every agent call.
    expect(calls).toEqual(
      [sql.SOURCE_IDS_SQL, sql.OVERVIEW_PARSE_RUNS_SQL].map(
        (text) => `SELECT * FROM (${text}) LIMIT 5001`,
      ),
    );
  });
});

describe("named concepts in the final SQL", () => {
  const texts: Record<string, string> = {
    transactions: sql.transactionsSql({}, 0).sql,
    latestBalances: sql.latestBalancesSql({}, 0, CANDIDATE_LIMIT).sql,
    latestSummaries: sql.latestBalancesSql({ measureView: "summaries" }, 0, PAGE_LIMIT).sql,
    balanceHistory: sql.balanceHistorySql({}, 0).sql,
    positions: sql.positionsSql({}, 0).sql,
    positionCut: sql.POSITION_CUT_SQL,
    positionValuations: sql.POSITION_VALUATIONS_SQL,
    artifacts: sql.ARTIFACTS_SQL,
    artifactDetail: sql.ARTIFACT_DETAIL_SQL,
    artifactParseRuns: sql.ARTIFACT_PARSE_RUNS_SQL,
    provenance: sql.PROVENANCE_SQL,
    observationDetail: sql.observationDetailSql("balance"),
    parseRunObservations: sql.parseRunObservationsSql("valuation"),
    filterSources: sql.FILTER_SOURCES_SQL,
    filterAccounts: sql.filterAccountsSql("transaction_observations", null),
    filterBalanceAccounts: sql.filterAccountsSql(
      "balance_observations",
      sql.balanceFilterScope("summaries"),
    ),
    filterDimensions: sql.filterDimensionsSql(sql.balanceFilterScope(undefined)),
    overviewSources: sql.OVERVIEW_SOURCES_SQL,
    sourceIds: sql.SOURCE_IDS_SQL,
    overviewFetchRuns: sql.OVERVIEW_FETCH_RUNS_SQL,
    sourceFetchRunCounts: sql.SOURCE_FETCH_RUN_COUNTS_SQL,
    overviewParseRuns: sql.OVERVIEW_PARSE_RUNS_SQL,
    rawDownload: sql.RAW_DOWNLOAD_SQL,
    ...Object.fromEntries(
      sql.COUNTED_RELATIONS.map(([table, relation]) => [`count:${table}`, sql.countSql(relation)]),
    ),
  };

  test("every read names a sealed observation view and no bare Layer A table", () => {
    for (const [name, full] of Object.entries(texts)) {
      // The Vpass start picks ids from the raw table by its month index (CORE
      // 0160) and every page it offers is read again through the views;
      // vpass-statement-slots.test.ts holds it to visible runs.
      const text = beforeVpassSlotStart(full);
      expect(text, name).toMatch(/\bobservation_(fetch_artifacts|fetch_runs|sources)\b/);
      expect(text, name).not.toMatch(/\b(fetch_runs|fetch_artifacts|sources)\b/);
      // The download path reads the raw table only through a visible artifact.
      if (name !== "rawDownload") expect(text, name).not.toMatch(/\braw_objects\b/);
      else expect(text).toMatch(/raw_objects o JOIN observation_fetch_artifacts a ON a\.sha256/);
      // parse_runs is a base table by design; it is always bound to a visible artifact.
      if (/\bparse_runs\b/.test(text)) expect(text, name).toMatch(/observation_fetch_artifacts/);
    }
  });

  test("pending parse runs are excluded wherever recorded results are shown", () => {
    for (const name of [
      "balanceHistory",
      "artifacts",
      "artifactParseRuns",
      "provenance",
      "observationDetail",
      "parseRunObservations",
      "filterBalanceAccounts",
      "filterDimensions",
      "overviewParseRuns",
      "count:parse_runs",
      "count:balance_observations",
    ])
      expect(texts[name], name).toMatch(/p\.status <> 'pending'/);
  });

  test("current lists apply the active-state projection and snapshot membership", () => {
    const active = activeStateProjection.predicate;
    // D13: publication AND the dataset's eligibility scope. The run-scope half
    // is the pre-PR-14 text verbatim; the unit-scope half can only fire for a
    // dataset an operator named in `dataset_snapshot_policies`, and no row is
    // seeded that way, so the served set is unchanged.
    expect(active).toContain(
      "EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = p.id) AND (f.status = 'success' AND f.failure_count = 0",
    );
    expect(active).toContain("unit_policy.unit_scope = 'unit'");
    expect(active).toContain("artifact_unit.unit_status = 'success'");
    expect(unitParseable.predicate("f")).toBe("f.status = 'success' AND f.failure_count = 0");
    expect(unitParseable.policyPredicate("f", "fa")).toBe(
      active.slice(active.indexOf(" AND (") + 5),
    );
    for (const name of ["latestBalances", "positions", "positionValuations"])
      expect(texts[name], name).toContain(active);
    // Transactions starts from the publications, so a parse without one is not
    // reached, and applies the same eligibility to each capture (ADR 0129).
    expect(texts["transactions"]).toContain(
      `FROM transaction_parses published
         CROSS JOIN parse_runs p ON p.id = published.parse_run_id
         CROSS JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
         CROSS JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
         WHERE ${unitParseable.policyPredicate("f", "fa")}
           AND p.parser_name <> 'sony-bank-history-json'`,
    );
    for (const name of ["latestBalances", "positions", "positionValuations"]) {
      expect(texts[name], name).toContain(completeSnapshotCandidates.ctes);
      expect(texts[name], name).toContain(completeSnapshotCandidates.currentMember);
    }
    expect(texts.balanceHistory).not.toContain(active);
    expect(texts.latestSummaries).toContain("rank_in_group = 1 OR (source_id = 'myjcb'");
    expect(texts.latestBalances).toMatch(/rank_in_group = 1\)\s+WHERE 1\s+ORDER BY/);
  });

  test("snapshot candidates are built over the visible views by name", () => {
    expect(snapshotCtes(LOCAL_SNAPSHOT_RELATIONS)).toBe(SNAPSHOT_CTES);
    expect(completeSnapshotCandidates.ctes).toContain("FROM observation_fetch_artifacts fa");
    expect(completeSnapshotCandidates.ctes).toContain("JOIN observation_fetch_runs f ON");
    expect(completeSnapshotCandidates.ctes).not.toMatch(/\bfetch_artifacts fa\b/);
    // A parse completes a snapshot only when it is the published run; the
    // supersession pointer no longer decides membership.
    expect(completeSnapshotCandidates.ctes).toContain(
      "EXISTS (SELECT 1 FROM published_parse_runs published\n                  WHERE published.parse_run_id = complete_parse.id)",
    );
    expect(completeSnapshotCandidates.ctes).not.toContain("superseded_by_parse_run_id");
    expect(publishedParses.predicate("x")).toBe(
      "EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = x.id)",
    );
    expect(legacyPublishedParses.predicate("x")).toBe(
      "x.superseded_by_parse_run_id IS NULL AND x.status = 'ok'",
    );
    expect(visibleEvidence.rawObjects).toContain("observation_raw_objects");
  });

  test("snapshot membership is chosen per dataset from the policy table, never from warning text alone", () => {
    const ctes = completeSnapshotCandidates.ctes;
    expect(ctes).toContain("FROM dataset_snapshot_policies");
    expect(ctes).toContain("CASE policy.policy_id");
    expect(ctes).toContain("WHEN 'coverage-v1' THEN EXISTS");
    expect(ctes).toContain("FROM parse_coverage_claims claim");
    expect(ctes).toContain("claim.membership_complete = 1");
    // The legacy adapter remains, confined to the ELSE branch.
    expect(ctes).toContain("json_each(complete_parse.warnings_json)");
    const db = migratedDatabase();
    expect(
      db
        .query("SELECT count(*) AS n FROM dataset_snapshot_policies WHERE snapshot_selection = 1")
        .get(),
    ).toEqual({
      n: SNAPSHOT_DATASETS.length,
    });
    expect(
      db
        .query(
          "SELECT parser_name,dataset FROM dataset_snapshot_policies WHERE snapshot_selection=1 ORDER BY parser_name,dataset",
        )
        .all(),
    ).toEqual(
      SNAPSHOT_DATASETS.map(([parser_name, dataset]) => ({ parser_name, dataset })).sort((a, b) =>
        `${a.parser_name}:${a.dataset}` < `${b.parser_name}:${b.dataset}` ? -1 : 1,
      ),
    );
    expect(
      db
        .query(
          "SELECT source_id,parser_name,dataset,unit_scope,snapshot_selection FROM dataset_snapshot_policies WHERE snapshot_selection<>1 OR unit_scope<>'run' ORDER BY parser_name,dataset",
        )
        .all(),
    ).toEqual(
      [
        {
          source_id: "myjcb",
          parser_name: "myjcb-credit-ledger",
          dataset: "credit-ledger",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-credit-past-month-balances",
          dataset: "credit-past-months",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-credit-statement-total",
          dataset: "credit-detail",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-debit-ledger",
          dataset: "debit-detail",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-debit-other-statement",
          dataset: "debit-other-detail",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-jpoint-balance",
          dataset: "jpoint-balance",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-jpoint-history",
          dataset: "jpoint-history",
          unit_scope: "unit",
          snapshot_selection: 1,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-skip-payment-schedule",
          dataset: "credit-schedule",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "sbi-securities",
          parser_name: "sbi-delivered-document-metadata",
          dataset: "delivered-document-pdf",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "sbi-shinsei-bank",
          parser_name: "sbi-shinsei-monthly-report-metadata",
          dataset: "monthly-report-pdf",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "sbi-shinsei-bank",
          parser_name: "sbi-shinsei-savings-activity",
          dataset: "savings-activity",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        ...D_POINT_UNIT_POLICIES,
        ...JMB_UNIT_POLICIES,
        ...WESTER_UNIT_POLICIES,
        ...SMART_EX_UNIT_POLICIES,
        ...SUMISHIN_SBI_UNIT_POLICIES,
        ...EPOS_UNIT_POLICIES,
        {
          source_id: "mercari-family",
          parser_name: "mercari-sales-history",
          dataset: "sales-history",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        ...["billing-overview", "confirmed-usage", "unconfirmed-usage"].map((dataset) => ({
          source_id: "mufg-card",
          parser_name: "mufg-card-" + dataset,
          dataset,
          unit_scope: "unit",
          snapshot_selection: dataset === "unconfirmed-usage" ? 0 : 1,
        })),
        ...myJcbDocumentUnitPolicies,
        ...SBI_VC_UNIT_POLICIES,
        ...smbcUnitPolicies,
        {
          source_id: "sony-bank",
          parser_name: "sony-bank-document-metadata",
          dataset: "delivered-document-pdf",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "vpass",
          parser_name: "vpass-benefit-progress",
          dataset: "benefit-progress",
          unit_scope: "unit",
          snapshot_selection: 1,
        },
        {
          source_id: "vpass",
          parser_name: "vpass-credit-snapshot",
          dataset: "credit-snapshot",
          unit_scope: "unit",
          snapshot_selection: 1,
        },
        ...prestiaUnitPolicies,
        ...sbiUnitPolicies,
      ].sort(compareUnitPolicies),
    );
    expect(
      db
        .query(
          "SELECT count(*) AS n FROM dataset_snapshot_policies WHERE policy_id <> 'legacy-warning-compat-v1' AND parser_name NOT IN ('vpass-benefit-progress', 'st-george-balances', 'yodobashi-balance', 'wester-points-balance', 'wester-points-history', 'ponta-balance', 'moppy-balance', 'merpay-points-balance', 'jal-mileage-bank-miles-balance', 'jal-mileage-bank-miles-activity', 'sumishin-sbi-bank-balance', 'sumishin-sbi-bank-activity', 'recruit-point-balances', 'sbi-shinsei-exchange-rate', 'prestia-bank-balances', 'prestia-bank-activity', 'prestia-bank-statement', 'sbi-shinsei-monthly-report-metadata', 'moneyforward-detail-balances', 'sbi-income-payments', 'sbi-realised-gains', 'vpass-credit-snapshot', 'myjcb-jpoint-history', 'd-point-balance', 'd-point-history', 'smart-ex-points-balance', 'smart-ex-points-history', 'smart-ex-usage-history', 'mercari-sales-history', 'mufg-card-billing-overview', 'mufg-card-confirmed-usage', 'mufg-card-unconfirmed-usage', 'epos-monthly-usage', 'epos-payment-history', 'epos-payments', 'epos-points', 'epos-prepaid-balance', 'sbi-vc-document-metadata', 'sbi-delivered-document-metadata', 'myjcb-statement-document-metadata', 'smbc-direct-transactions', 'smbc-foreign-ordinary-balance', 'smbc-foreign-ordinary-history', 'sbi-shinsei-savings-activity', 'sbi-account-assets-history', 'sbi-domestic-trade-records', 'sbi-foreign-cash-history', 'sbi-foreign-trade-records', 'sbi-yen-detail-history', 'sony-bank-realised-gains', 'sony-bank-document-metadata')",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(
      db
        .query(
          "SELECT parser_name,policy_id,required_parser_version,replaces_previous_on_complete_empty,unit_scope,snapshot_selection FROM dataset_snapshot_policies WHERE source_id='recruit-point' AND dataset='balances'",
        )
        .all(),
    ).toEqual([
      {
        parser_name: "recruit-point-balances",
        policy_id: "coverage-v1",
        required_parser_version: null,
        replaces_previous_on_complete_empty: 0,
        unit_scope: "run",
        snapshot_selection: 1,
      },
    ]);
    expect(
      db
        .query(
          "SELECT policy_id FROM dataset_snapshot_policies WHERE parser_name = 'st-george-balances'",
        )
        .get(),
    ).toEqual({ policy_id: "coverage-v1" });
    expect(
      db
        .query(
          "SELECT parser_name,policy_id,required_parser_version,replaces_previous_on_complete_empty FROM dataset_snapshot_policies WHERE source_id='epos' ORDER BY parser_name",
        )
        .all(),
    ).toEqual(
      EPOS_UNIT_POLICIES.map(({ parser_name }) => ({
        parser_name,
        policy_id: "coverage-v1",
        required_parser_version: null,
        replaces_previous_on_complete_empty: 0,
      })),
    );
    expect(
      db
        .query(
          "SELECT policy_id,required_parser_version,replaces_previous_on_complete_empty,unit_scope FROM dataset_snapshot_policies WHERE parser_name='moneyforward-detail-balances'",
        )
        .get(),
    ).toEqual({
      policy_id: "coverage-v1",
      required_parser_version: null,
      replaces_previous_on_complete_empty: 0,
      unit_scope: "run",
    });
    expect(
      db
        .query(
          "SELECT policy_id,required_parser_version,replaces_previous_on_complete_empty,unit_scope FROM dataset_snapshot_policies WHERE source_id='prestia' AND dataset='prestia-bank-balance-html' AND parser_name='prestia-bank-balances'",
        )
        .get(),
    ).toEqual({
      policy_id: "coverage-v1",
      required_parser_version: null,
      replaces_previous_on_complete_empty: 0,
      unit_scope: "unit",
    });
    expect(
      db
        .query(
          "SELECT policy_id,required_parser_version,replaces_previous_on_complete_empty FROM dataset_snapshot_policies WHERE parser_name = 'sbi-shinsei-exchange-rate' AND dataset = 'exchange-rate'",
        )
        .get(),
    ).toEqual({
      policy_id: "coverage-v1",
      required_parser_version: null,
      replaces_previous_on_complete_empty: 0,
    });
    // The shadow comparison compiles on the production schema and reads the views.
    expect(db.query(snapshotPolicyComparison.sql).all()).toEqual([]);
    expect(snapshotPolicyComparison.sql).toContain("FROM observation_fetch_artifacts fa");
    expect(snapshotPolicyComparison.sql).not.toMatch(/\bfetch_artifacts fa\b/);
  });

  test("D13 predicates are separate names with the documented defaults", () => {
    expect(evidenceExists.predicate("a")).toBe(
      "EXISTS (SELECT 1 FROM observation_raw_objects o WHERE o.sha256 = a.sha256)",
    );
    // Parse eligibility keeps the run-level rule until unit-independent-v1 is enabled.
    expect(unitParseable.scope).toBe("run");
    expect(unitParseable.unitPolicy).toBe("unit-independent-v1");
    expect(unitParseable.predicate("r")).toBe(successfulFetchRuns.predicate("r"));
    expect(unitParseable.predicate("r")).toBe("r.status = 'success' AND r.failure_count = 0");
    expect(snapshotAdoptable.ctes).toBe(completeSnapshotCandidates.ctes);
    expect(snapshotAdoptable.predicate).toBe(completeSnapshotCandidates.currentMember);
    // Nothing is summable until an aggregation policy exists.
    expect(economicallySummable.policy).toBeNull();
    expect(economicallySummable.predicate()).toBe("0");
    const db = migratedDatabase();
    expect(db.query(`SELECT ${economicallySummable.predicate()} AS summable`).get()).toEqual({
      summable: 0,
    });
    // The classic SBI VC and SMBC snapshots, the Vpass credit snapshot and the
    // J-POINT history use unit scope, alongside eligibility-only policies; this
    // fixture has no successful unit artifact.
    expect(
      db
        .query(
          `SELECT COUNT(*) AS n FROM observation_fetch_artifacts fa
             JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
            WHERE ${unitParseable.unitPredicate("fa")}`,
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(
      db
        .query(
          "SELECT parser_name,dataset,unit_scope FROM dataset_snapshot_policies WHERE snapshot_selection=1 AND unit_scope<>'run' ORDER BY parser_name",
        )
        .all(),
    ).toEqual([
      { parser_name: "d-point-balance", dataset: "balance", unit_scope: "unit" },
      ...EPOS_UNIT_POLICIES.filter((row) => row.snapshot_selection === 1).map(
        ({ parser_name, dataset, unit_scope }) => ({ parser_name, dataset, unit_scope }),
      ),
      {
        parser_name: "jal-mileage-bank-miles-balance",
        dataset: "miles-balance",
        unit_scope: "unit",
      },
      {
        parser_name: "mufg-card-billing-overview",
        dataset: "billing-overview",
        unit_scope: "unit",
      },
      { parser_name: "mufg-card-confirmed-usage", dataset: "confirmed-usage", unit_scope: "unit" },
      { parser_name: "myjcb-jpoint-history", dataset: "jpoint-history", unit_scope: "unit" },
      {
        parser_name: "prestia-bank-balances",
        dataset: "prestia-bank-balance-html",
        unit_scope: "unit",
      },
      ...sbiUnitPolicies
        .filter((row) => row.snapshot_selection === 1)
        .map(({ parser_name, dataset, unit_scope }) => ({ parser_name, dataset, unit_scope })),
      { parser_name: "sbi-vc-account-margin", dataset: "account-margin", unit_scope: "unit" },
      { parser_name: "sbi-vc-cash-balances", dataset: "cash-balances", unit_scope: "unit" },
      { parser_name: "sbi-vc-position-summary", dataset: "position-summary", unit_scope: "unit" },
      { parser_name: "smart-ex-points-balance", dataset: "points-balance", unit_scope: "unit" },
      { parser_name: "smbc-direct-balance", dataset: "balance-normalized", unit_scope: "unit" },
      {
        parser_name: "smbc-foreign-ordinary-balance",
        dataset: "foreign-ordinary-aud-balance",
        unit_scope: "unit",
      },
      { parser_name: "sumishin-sbi-bank-balance", dataset: "balance", unit_scope: "unit" },
      { parser_name: "vpass-benefit-progress", dataset: "benefit-progress", unit_scope: "unit" },
      { parser_name: "vpass-credit-snapshot", dataset: "credit-snapshot", unit_scope: "unit" },
      { parser_name: "wester-points-balance", dataset: "points-balance", unit_scope: "unit" },
    ]);
    expect(
      db
        .query(
          "SELECT source_id,parser_name,dataset,unit_scope,snapshot_selection FROM dataset_snapshot_policies WHERE snapshot_selection<>1 OR unit_scope<>'run' ORDER BY parser_name,dataset",
        )
        .all(),
    ).toEqual(
      [
        {
          source_id: "myjcb",
          parser_name: "myjcb-credit-ledger",
          dataset: "credit-ledger",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-credit-past-month-balances",
          dataset: "credit-past-months",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-credit-statement-total",
          dataset: "credit-detail",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-debit-ledger",
          dataset: "debit-detail",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-debit-other-statement",
          dataset: "debit-other-detail",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-jpoint-balance",
          dataset: "jpoint-balance",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-jpoint-history",
          dataset: "jpoint-history",
          unit_scope: "unit",
          snapshot_selection: 1,
        },
        {
          source_id: "myjcb",
          parser_name: "myjcb-skip-payment-schedule",
          dataset: "credit-schedule",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "sbi-securities",
          parser_name: "sbi-delivered-document-metadata",
          dataset: "delivered-document-pdf",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "sbi-shinsei-bank",
          parser_name: "sbi-shinsei-monthly-report-metadata",
          dataset: "monthly-report-pdf",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "sbi-shinsei-bank",
          parser_name: "sbi-shinsei-savings-activity",
          dataset: "savings-activity",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        ...D_POINT_UNIT_POLICIES,
        ...JMB_UNIT_POLICIES,
        ...WESTER_UNIT_POLICIES,
        ...SMART_EX_UNIT_POLICIES,
        ...SUMISHIN_SBI_UNIT_POLICIES,
        ...EPOS_UNIT_POLICIES,
        {
          source_id: "mercari-family",
          parser_name: "mercari-sales-history",
          dataset: "sales-history",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        ...["billing-overview", "confirmed-usage", "unconfirmed-usage"].map((dataset) => ({
          source_id: "mufg-card",
          parser_name: "mufg-card-" + dataset,
          dataset,
          unit_scope: "unit",
          snapshot_selection: dataset === "unconfirmed-usage" ? 0 : 1,
        })),
        ...myJcbDocumentUnitPolicies,
        ...SBI_VC_UNIT_POLICIES,
        ...smbcUnitPolicies,
        {
          source_id: "sony-bank",
          parser_name: "sony-bank-document-metadata",
          dataset: "delivered-document-pdf",
          unit_scope: "unit",
          snapshot_selection: 0,
        },
        {
          source_id: "vpass",
          parser_name: "vpass-benefit-progress",
          dataset: "benefit-progress",
          unit_scope: "unit",
          snapshot_selection: 1,
        },
        {
          source_id: "vpass",
          parser_name: "vpass-credit-snapshot",
          dataset: "credit-snapshot",
          unit_scope: "unit",
          snapshot_selection: 1,
        },
        ...prestiaUnitPolicies,
        ...sbiUnitPolicies,
      ].sort(compareUnitPolicies),
    );
  });

  test("the publication gate decides every current read and every recorded read", () => {
    // Current lists: the projection, never the legacy pointer rule.
    // Transactions reads no parse but the ones the pointers name.
    expect(texts["transactions"]).toContain(
      `transaction_parses AS MATERIALIZED (
         SELECT published.parse_run_id
         FROM ${publishedParses.relation} published`,
    );
    for (const name of ["transactions", "latestBalances", "positions", "positionValuations"]) {
      if (name !== "transactions")
        expect(texts[name], name).toContain(publishedParses.predicate("p"));
      expect(texts[name], name).not.toContain(legacyPublishedParses.predicate("p"));
    }
    // Recorded reads: an ok run that is neither published nor superseded (a
    // future candidate) is not a visible result anywhere, ids included.
    expect(recordedParses.predicate("p")).toBe(
      "p.status <> 'pending' AND (p.status = 'error' OR p.superseded_by_parse_run_id IS NOT NULL OR EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = p.id))",
    );
    for (const name of [
      "balanceHistory",
      "artifacts",
      "artifactParseRuns",
      "provenance",
      "observationDetail",
      "parseRunObservations",
      "overviewParseRuns",
      "count:parse_runs",
      "count:transaction_observations",
    ])
      expect(texts[name], name).toContain(recordedParses.predicate("p"));
    // Health: a failure is repaired only by a newer published parse.
    expect(sql.PARSING_HEALTH_SQL).toContain("FROM published_parse_runs published");
    expect(sql.PARSING_HEALTH_SQL).not.toContain("superseded_by_parse_run_id");
  });
});

describe("typed scope, ordering and paging", () => {
  test("filters apply after ranking and before ordering and paging, a source before both", () => {
    const page = sql.transactionsSql(
      { source: "s", account: "a", from: "2026-01-01", to: "2026-01-31", q: "cafe" },
      10,
    );
    expect(page.sql).toMatch(
      /WHERE rank_in_identity = 1\)\s+WHERE source_account = \? AND date\(substr\(as_of,1,10\), '\+0 days'\) = substr\(as_of,1,10\) AND substr\(as_of,1,10\) >= \? AND substr\(as_of,1,10\) <= \? AND \(instr\(lower\(coalesce\(description,''\)\), lower\(\?\)\) > 0 OR .*\)\s+ORDER BY COALESCE\(as_of, ''\) DESC, id DESC LIMIT 501 OFFSET \?$/s,
    );
    expect(page.sql.match(/fa\.source_id = \?/gu)).toHaveLength(1);
    expect(page.args).toEqual([
      "s",
      "a",
      "2026-01-01",
      "2026-01-31",
      "cafe",
      "cafe",
      "cafe",
      "cafe",
      "cafe",
      10,
    ]);
    const candidates = sql.latestBalancesSql(
      { source: "s", instrument: "JPY", measureView: "balances" },
      0,
      CANDIDATE_LIMIT,
    );
    expect(candidates.sql).toMatch(
      /WHERE NOT \(\(source_id = 'myjcb' AND parser LIKE .* AND source_id = \? AND instrument = \?\s+ORDER BY source_id, source_account, metric, instrument, id LIMIT 5001 OFFSET \?$/s,
    );
    expect(candidates.args).toEqual(["s", "JPY", 0]);
    expect(sql.positionsSql({ account: "a" }, 500).sql).toMatch(
      /ORDER BY source_id, source_account, security_code, id LIMIT 501 OFFSET \?$/,
    );
    expect(sql.balanceHistorySql({}, 0).sql).toMatch(
      /ORDER BY COALESCE\(as_of, observed_at, ''\) DESC, id DESC LIMIT 501 OFFSET \?$/,
    );
  });

  test("scope keys outside a query's allow-list are refused", () => {
    expect(() => scopePredicates({ metric: "cash" }, ["source"])).toThrow("not allowed");
    expect(() => sql.transactionsSql({ metric: "cash" }, 0)).toThrow("metric");
    expect(() => sql.positionsSql({ q: "text" }, 0)).toThrow("q");
    expect(() => sql.balanceHistorySql({ from: "2026-01-01" }, 0)).toThrow("from");
    expect(() => sql.transactionsSql({}, -1)).toThrow("offset");
    expect(scopePredicates({}, [])).toEqual({ where: "1", args: [] });
  });

  test("source data that looks like SQL stays a bound argument", () => {
    const literal = sql.transactionsSql({ q: "parse_runs" }, 0);
    const plain = sql.transactionsSql({ q: "cafe" }, 0);
    expect(literal.sql).toBe(plain.sql);
    expect(literal.args).toEqual([...Array<string>(5).fill("parse_runs"), 0]);
    const account = sql.latestBalancesSql({ account: "fetch_artifacts" }, 0, PAGE_LIMIT);
    expect(account.sql).toBe(sql.latestBalancesSql({ account: "x" }, 0, PAGE_LIMIT).sql);
    expect(account.args).toEqual(["fetch_artifacts", 0]);
  });

  test("a list past the bound is refused instead of truncated", async () => {
    const seen: string[] = [];
    const executor: SqlExecutor = {
      all: async <T>(text: string) => {
        seen.push(text);
        return Array.from({ length: 5001 }, (_, id) => ({ id })) as T[];
      },
      first: async () => null,
    };
    await expect(
      createObservationReader(executor).listArtifacts({ before: 1 }),
    ).rejects.toBeInstanceOf(ResultLimitExceededError);
    expect(seen[0]).toMatch(/^SELECT \* FROM \(.*\) LIMIT 5001$/s);
    class Http413 extends Error {}
    await expect(
      createObservationReader(executor, { limitExceeded: () => new Http413() }).listTransactions(
        NO_FILTER,
      ),
    ).rejects.toBeInstanceOf(Http413);
  });

  test("the capture's one latest-balance read refuses a set past the bound, not the union", async () => {
    const row = (id: number, latest: boolean, summary: boolean): LatestBalanceCandidateRow => ({
      id,
      source_id: "s",
      source_account: "a",
      metric: "m",
      instrument: "JPY",
      amount_minor: "1",
      amount_text: "1",
      as_of: null,
      observed_at: null,
      parser: "p@1",
      latest_in_group: latest ? 1 : 0,
      is_summary: summary ? 1 : 0,
    });
    const rows = (count: number, from: number, latest: boolean, summary: boolean) =>
      Array.from({ length: count }, (_, index) => row(from + index, latest, summary));
    // 5,000 balances and 5,000 older statement months: every set is within
    // the bound although the read returns 10,000 rows.
    const full = latestBalanceCandidateSets([
      ...rows(5000, 1, true, false),
      ...rows(5000, 10_001, false, true),
    ]);
    expect([full.latest.length, full.balances.length, full.summaries.length]).toEqual([
      5000, 5000, 5000,
    ]);
    // One ranked period total more puts the unfiltered list over the bound.
    expect(() =>
      latestBalanceCandidateSets([...rows(5000, 1, true, false), row(9000, true, true)]),
    ).toThrow(ResultLimitExceededError);
    expect(() => latestBalanceCandidateSets(rows(5001, 1, false, true))).toThrow(
      ResultLimitExceededError,
    );
    const seen: string[] = [];
    const executor: SqlExecutor = {
      all: async <T>(text: string) => {
        seen.push(text);
        return rows(10_001, 1, false, true) as T[];
      },
      first: async () => null,
    };
    await expect(readLatestBalanceCandidates(executor)).rejects.toBeInstanceOf(
      ResultLimitExceededError,
    );
    expect(seen[0]).toMatch(/ORDER BY id LIMIT 10001$/s);
  });
});

describe("mappers", () => {
  test("unreadable warnings stay visible rather than becoming no warnings", () => {
    expect(parseWarnings(null)).toEqual({ list: [], raw: null, parsed: true });
    expect(parseWarnings("")).toEqual({ list: [], raw: "", parsed: true });
    expect(parseWarnings('["a",1]')).toEqual({ list: ["a", "1"], raw: '["a",1]', parsed: true });
    expect(parseWarnings("{}")).toEqual({ list: [], raw: "{}", parsed: false });
    expect(parseWarnings("not json")).toEqual({ list: [], raw: "not json", parsed: false });
  });
});
