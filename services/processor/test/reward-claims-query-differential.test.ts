// Scoped extension proof against the exact candidate read shipped at f6fb5bdd.
// Full CORE migrations, real sealed observation/unit views, all triggers/foreign keys,
// no ANALYZE. Provider values are synthetic. No Worker runtime is started.
import { beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { QualityStore } from "../../../packages/read-model/test/collection-quality-fixture.ts";
import { myJcbJPointHistory } from "../../../packages/parsers/src/parsers/myjcb-jpoint-history.ts";
import { syntheticJPointHistory } from "../../../packages/parsers/test/myjcb-jpoint-history-fixture.ts";
import { fullCoreSchema } from "../../../packages/read-model/test/card-usage-scale-fixture.ts";
import { fromTemplate } from "../../../packages/read-model/test/schema-template.ts";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import {
  promoteRewardClaims,
  rewardCandidateQuery,
  rewardPromotionPending,
  REWARD_PROMOTION_RELEASE,
} from "../src/reward-claims-job.ts";
import { FROZEN_REWARD_CANDIDATE_QUERY } from "./reward-claims-legacy-query.ts";
import {
  FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY,
  FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY_SHA256,
} from "./reward-claims-account-legacy-query.ts";
const PRODUCER = "collector-r2-importer",
  CLIENT = "reward-query-fixture",
  SHA = "a".repeat(64);
type Bind = string | number | null;
interface Candidate {
  id: number;
  parse_run_id: number;
  source_id: string;
  parser_name: string;
  source_account: string;
  metric: string;
  instrument: string;
  observed_at: string | null;
  as_of: string | null;
  extra_json: string;
  decimal_status: string | null;
  coefficient: string | null;
  scale: number | null;
}
interface Spec {
  source: string;
  parser: string;
  account: string;
  metric: string;
  instrument: string;
  dataset: string;
  outcome: "success" | "partial" | "failed";
  unit: "none" | "success" | "failed" | "absent-report" | "safe-code";
  error: "none" | "run" | "own" | "sibling";
  siblingFailed: boolean;
  sealed: boolean;
  published: boolean;
  excluded: boolean;
  claimed: "none" | "current" | "previous";
  decimal: "exact" | "missing" | "unparsed" | "fraction" | "conflict";
  observedAt: string | null;
  asOf: string | null;
  extra: string;
}
const total: Spec = {
  source: "myjcb",
  parser: "myjcb-jpoint-balance",
  account: "myjcb:synthetic-a:j-point:total",
  metric: "displayed_jpoint_total",
  instrument: "J_POINT",
  dataset: "jpoint-balance",
  outcome: "success",
  unit: "success",
  error: "none",
  siblingFailed: false,
  sealed: true,
  published: true,
  excluded: false,
  claimed: "none",
  decimal: "exact",
  observedAt: "2099-01-01T00:00:00.000Z",
  asOf: null,
  extra: '{"synthetic":"total"}',
};
const legacy: Spec[] = [
  {
    ...total,
    source: "v-point",
    parser: "v-point-balance-info",
    account: "v-point:regular:0",
    metric: "available_point_bucket",
    instrument: "V_POINT",
    dataset: "balance-info",
    unit: "none",
  },
  {
    ...total,
    source: "v-point",
    parser: "v-point-balance-info",
    account: "v-point:store-limited:0",
    metric: "available_point_bucket",
    instrument: "V_POINT",
    dataset: "balance-info",
    unit: "none",
  },
  {
    ...total,
    source: "v-point",
    parser: "v-point-smfg-point",
    account: "v-point:smfg",
    metric: "displayed_point_balance",
    instrument: "V_POINT",
    dataset: "smfg-point",
    unit: "none",
  },
  {
    ...total,
    source: "v-point-pay",
    parser: "v-point-pay-notification-event",
    account: "v-point-pay:card",
    metric: "prepaid_balance_after_event",
    instrument: "JPY",
    dataset: "notification",
    unit: "none",
  },
  {
    ...total,
    source: "mobile-suica",
    parser: "mobile-suica-sf-history",
    account: "mobile-suica:sf",
    metric: "sf_balance_after_transaction",
    instrument: "JPY",
    dataset: "history",
    unit: "none",
  },
];
const overrides: Partial<Spec>[] = [
  {},
  { outcome: "partial" },
  { outcome: "failed" },
  { unit: "failed" },
  { unit: "none", outcome: "partial" },
  { unit: "absent-report", outcome: "partial" },
  { unit: "safe-code", outcome: "partial" },
  { error: "run" },
  { error: "own" },
  { error: "sibling" },
  { siblingFailed: true },
  { sealed: false },
  { published: false },
  { excluded: true },
  { claimed: "current" },
  { claimed: "previous" },
  { decimal: "missing" },
  { decimal: "unparsed" },
  { decimal: "fraction" },
  { decimal: "conflict" },
  { observedAt: null, asOf: "2099-01-02", extra: '{"synthetic":"as-of"}' },
  { source: "vpass" },
  { parser: "myjcb-credit-ledger" },
  { metric: "different_metric" },
  { instrument: "JPY" },
  { dataset: "credit-ledger" },
  { account: "myjcb::j-point:total" },
  { account: "myjcb:UPPER:j-point:total" },
  // SQLite's LIKE ignores ASCII case; the rule's account shape does not.
  { account: "myjcb:synthetic-a:J-POINT:TOTAL" },
  { account: "myjcb:-bad:j-point:total" },
  { account: "myjcb:a_b:j-point:total" },
  { account: "myjcb:conn:normal" },
  { account: `myjcb:${"a".repeat(65)}:j-point:total` },
  { account: `myjcb:${"a".repeat(64)}:j-point:total` },
  { account: "myjcb:a:j-point:total" },
  // SQLite's `length`, `substr` and GLOB stop at a NUL; the rule reads it all.
  { account: "myjcb:a:j-point:total\u0000x" },
];
function fullSchema(): Database {
  const db = fromTemplate("reward-candidate-differential-full-core", () => {
    // The same migrated CORE bytes `QualityStore` copies, so the process
    // replays the migrations once for both kinds of store, in `beforeAll`.
    const db = fullCoreSchema();
    db.run(
      "INSERT INTO ingest_clients(id,display_name,active) VALUES(?,'Synthetic reward query',1)",
      [CLIENT],
    );
    db.run("INSERT INTO ingest_client_producers(ingest_client_id,producer_id) VALUES(?,?)", [
      CLIENT,
      PRODUCER,
    ]);
    for (const source of ["myjcb", "v-point", "v-point-pay", "mobile-suica", "vpass"])
      db.run(
        "INSERT INTO ingest_client_routes(ingest_client_id,producer_id,source_id) VALUES(?,?,?)",
        [CLIENT, PRODUCER, source],
      );
    db.run(
      "INSERT INTO raw_objects(sha256,byte_size,blob_key,first_stored_at_ms) VALUES(?,3,'objects/synthetic-reward-query',0)",
      [SHA],
    );
    return db;
  });
  db.exec("PRAGMA foreign_keys=ON");
  return db;
}
beforeAll(() => fullSchema().close(), 30000);
function claim(
  db: Database,
  row: Pick<Candidate, "id" | "parse_run_id" | "parser_name" | "source_id">,
  release: string,
): void {
  const program =
    row.parser_name === "myjcb-jpoint-balance" || row.parser_name === "myjcb-jpoint-history"
      ? "program:j-point"
      : row.source_id === "v-point-pay"
        ? "program:v-point-pay"
        : row.source_id === "mobile-suica"
          ? "program:mobile-suica-sf"
          : "program:v-point";
  db.query(
    `INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,source_fact_id,program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,promotion_release,recorded_at) VALUES(?,?,'balance',?,?,?,?,'unclassified','[]','synthetic-unit','1000',0,'exact',NULL,'2099-01-01',?,'2099-01-01')`,
  ).run(
    `synthetic:${row.id}:${release}`,
    row.parse_run_id,
    row.id,
    program,
    `holding:${row.id}`,
    `bucket:${row.id}`,
    release,
  );
}
function seed(db: Database, spec: Spec, id: number): Candidate {
  const run = (sql: string, ...args: Bind[]) => db.query(sql).run(...args);
  const at = 4070908800000 + id;
  const descriptor = id.toString(16).padStart(64, "0");
  run(
    "INSERT INTO acquisition_sessions(id,producer_id,first_recorded_by_client_id,external_id_namespace,external_session_id,first_recorded_at_ms) VALUES(?,?,?,'synthetic-reward-query',?,?)",
    id,
    PRODUCER,
    CLIENT,
    `session-${id}`,
    at,
  );
  run(
    "INSERT INTO fetch_runs(id,acquisition_session_id,producer_id,source_id,first_recorded_by_client_id,source_run_key,first_recorded_at_ms) VALUES(?,?,?,?,?,?,?)",
    id,
    id,
    PRODUCER,
    spec.source,
    CLIENT,
    `run-${id}`,
    at,
  );
  const unit = spec.unit === "none" ? null : id * 10;
  const sibling = id * 10 + 1;
  function addUnit(value: number, outcome: string | null, code: string | null) {
    run(
      "INSERT INTO fetch_units(id,fetch_run_id,unit_kind,unit_key,terminal_report_required,recorded_by_client_id,recorded_at_ms) VALUES(?,?,'reward-balance',?,0,?,?)",
      value,
      id,
      `unit-${value}`,
      CLIENT,
      at,
    );
    if (outcome !== null)
      run(
        "INSERT INTO fetch_unit_reports(fetch_unit_id,report_key,report_kind,recorded_by_client_id,normalized_outcome,safe_failure_code,recorded_at_ms) VALUES(?,'terminal','terminal',?,?,?,?)",
        value,
        CLIENT,
        outcome,
        code,
        at,
      );
  }
  if (unit !== null)
    addUnit(
      unit,
      spec.unit === "absent-report" ? null : spec.unit === "failed" ? "failed" : "success",
      spec.unit === "safe-code" ? "synthetic_unavailable" : null,
    );
  if (spec.siblingFailed || spec.error === "sibling")
    addUnit(sibling, spec.siblingFailed ? "failed" : "success", null);
  const artifacts: [number, string, number | null, string][] = [
    [id * 10, "provider_response", unit, `${id}/jpoint-balance.json`],
  ];
  if (spec.error !== "none")
    artifacts.push([
      id * 10 + 1,
      "collector_error",
      spec.error === "run" ? null : spec.error === "sibling" ? sibling : unit,
      `error-${id}.json`,
    ]);
  for (const [artifact, role, owner, key] of artifacts)
    run(
      "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,producer_id,first_ingested_by_client_id,fetch_unit_id,artifact_key,artifact_role,payload_fidelity,container_kind,lineage_disposition,dataset,declared_media_type,media_type_basis,fetched_at_ms,fetched_at_basis,sha256,byte_size,descriptor_version,descriptor_sha256,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?,?,'single','not_applicable',?,'application/json','response_header',?,'response',?,3,'v1',?,?)",
      artifact,
      id,
      spec.source,
      PRODUCER,
      CLIENT,
      owner,
      key,
      role,
      role === "collector_error" ? "generated" : "exact",
      spec.dataset,
      at,
      SHA,
      descriptor,
      at,
    );
  run(
    "INSERT INTO run_inventories(id,fetch_run_id,inventory_sha256,expected_artifact_count,declaration_basis,created_at_ms,created_by_client_id) VALUES(?,?,?,?,'operator',?,?)",
    id,
    id,
    descriptor,
    artifacts.length,
    at,
    CLIENT,
  );
  for (const [, , , key] of artifacts)
    run(
      "INSERT INTO run_inventory_items(inventory_id,fetch_run_id,artifact_key,sha256,descriptor_sha256) VALUES(?,?,?,?,?)",
      id,
      id,
      key,
      SHA,
      descriptor,
    );
  run(
    "INSERT INTO fetch_run_reports(fetch_run_id,report_key,report_kind,recorded_by_client_id,normalized_outcome,recorded_at_ms) VALUES(?,'terminal','terminal',?,?,?)",
    id,
    CLIENT,
    spec.outcome,
    at,
  );
  if (spec.sealed)
    run(
      "INSERT INTO fetch_run_seals(inventory_id,fetch_run_id,sealed_at_ms,sealed_by_client_id) VALUES(?,?,?,?)",
      id,
      id,
      at,
      CLIENT,
    );
  if (spec.excluded)
    run(
      "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind,reason_code,recorded_at_ms) VALUES(?,'exclude_from_financial_views','synthetic-query-excluded',?)",
      id,
      at,
    );
  run(
    "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'1.0.0','2099-01-01','pending','[]')",
    id,
    id * 10,
    spec.parser,
  );
  const amount =
    spec.decimal === "missing"
      ? null
      : spec.decimal === "unparsed"
        ? "not-a-number"
        : spec.decimal === "fraction"
          ? "12.50"
          : "1000";
  run(
    "INSERT INTO balance_observations(id,parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,observed_at,as_of,raw_locator,extra_json) VALUES(?,?,?,?,?,?,0,?,?,?,'json:$.synthetic',?)",
    id,
    id,
    spec.account,
    spec.metric,
    spec.decimal === "conflict" ? 2 : null,
    amount,
    spec.instrument,
    spec.observedAt,
    spec.asOf,
    spec.extra,
  );
  run("UPDATE parse_runs SET status='ok' WHERE id=?", id);
  if (spec.published) {
    run(
      "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,NULL,?,'normal','pipeline','parse_ok','2099-01-01')",
      id * 10,
      spec.parser,
      id,
    );
    run(
      "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,'1.0.0','2099-01-01','normal')",
      id * 10,
      spec.parser,
      id,
    );
  }
  const decimal = db
    .query<{ status: string; coefficient: string | null; scale: number | null }, number[]>(
      "SELECT status,coefficient,scale FROM observation_decimal_values WHERE kind='balance' AND observation_id=? AND policy_version='decimal-v1'",
    )
    .get(id)!;
  const row: Candidate = {
    id,
    parse_run_id: id,
    source_id: spec.source,
    parser_name: spec.parser,
    source_account: spec.account,
    metric: spec.metric,
    instrument: spec.instrument,
    observed_at: spec.observedAt,
    as_of: spec.asOf,
    extra_json: spec.extra,
    decimal_status: decimal.status,
    coefficient: decimal.coefficient,
    scale: decimal.scale,
  };
  if (spec.claimed !== "none")
    claim(
      db,
      row,
      spec.claimed === "current" ? REWARD_PROMOTION_RELEASE : "reward-promotion-previous",
    );
  return row;
}
// Independent expected extension: public source/parser/measure, valid connection total,
// sealed/published/not-excluded, plus whole-run success or its own successful unit.
// It deliberately does not read PROMOTION_RULES, current SQL, or the generic SQL helper.
// The promotion rule's own total account shape (`matches`), restated here so
// the expectation never reads the job's regular expression or its SQL.
const TOTAL_ACCOUNT = /^myjcb:[a-z0-9][a-z0-9-]{0,63}:j-point:total$/u;
function expectedPoint(spec: Spec, policyEnabled: boolean): boolean {
  const whole =
    spec.outcome === "success" &&
    spec.error === "none" &&
    !spec.siblingFailed &&
    spec.unit !== "failed" &&
    spec.unit !== "safe-code";
  const own =
    policyEnabled &&
    spec.dataset === "jpoint-balance" &&
    spec.unit === "success" &&
    spec.error !== "run" &&
    spec.error !== "own";
  return (
    spec.source === "myjcb" &&
    spec.parser === "myjcb-jpoint-balance" &&
    spec.metric === "displayed_jpoint_total" &&
    spec.instrument === "J_POINT" &&
    TOTAL_ACCOUNT.test(spec.account) &&
    spec.sealed &&
    spec.published &&
    !spec.excluded &&
    spec.claimed !== "current" &&
    (whole || own)
  );
}
function query(db: Database, sql: string, bindings: readonly (string | number)[]): Candidate[] {
  return db.query<Candidate, SQLQueryBindings[]>(sql).all(...bindings);
}
function current(db: Database, limit: number): Candidate[] {
  const q = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, limit);
  return query(db, q.sql, q.bindings);
}
function frozen(db: Database, limit: number): Candidate[] {
  return query(db, FROZEN_REWARD_CANDIDATE_QUERY.sql, [
    REWARD_PROMOTION_RELEASE,
    limit,
    ...FROZEN_REWARD_CANDIDATE_QUERY.scopeBindings,
  ]);
}
/** The read as e8f455ed9 shipped it, before the history account filter narrowed. */
function shipped(db: Database, limit: number): Candidate[] {
  return query(db, FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY.sql, [
    REWARD_PROMOTION_RELEASE,
    limit,
    ...FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY.scopeBindings,
  ]);
}
function drain(db: Database, limit: number, legacyQuery = false): Candidate[] {
  db.exec("SAVEPOINT candidate_drain");
  try {
    const all: Candidate[] = [];
    for (let page = 0; page < 10000; page++) {
      const rows = legacyQuery ? frozen(db, limit) : current(db, limit);
      if (rows.length === 0) return all;
      expect(rows).toEqual(legacyQuery ? [...rows].sort((a, b) => a.id - b.id) : newestFirst(rows));
      for (const row of rows) {
        expect(all.some((old) => old.id === row.id)).toBe(false);
        claim(db, row, REWARD_PROMOTION_RELEASE);
      }
      all.push(...rows);
    }
    throw new Error("candidate drain did not terminate");
  } finally {
    db.exec("ROLLBACK TO candidate_drain; RELEASE candidate_drain");
  }
}
/**
 * The current read's order (ADR 0049, amendment of 2026-12-24): the newest
 * capture first, an undated row last, and rows of one capture by id. The
 * frozen and shipped reads answer by id.
 */
function newestFirst(rows: readonly Candidate[]): Candidate[] {
  const at = (row: Candidate) => row.observed_at ?? row.as_of;
  return [...rows].sort((a, b) => {
    const [left, right] = [at(a), at(b)];
    if (left === right) return a.id - b.id;
    if (left === null || right === null) return left === null ? 1 : -1;
    return left < right ? 1 : -1;
  });
}
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
const CASES = overrides.flatMap((change) => [
  ...legacy.map((base) => ({ ...base, ...change })),
  { ...total, ...change },
]);
for (const [name, specs] of [
  ["scaled", Array.from({ length: 8 }, () => CASES).flat()],
  ...Array.from({ length: 8 }, (_, index) => {
    const next = random(index + 1);
    return [
      `random seed ${index + 1}`,
      Array.from({ length: 180 }, () => ({
        ...[...legacy, total][Math.floor(next() * 6)]!,
        ...overrides[Math.floor(next() * overrides.length)]!,
      })),
    ] as const;
  }),
] as const)
  test(`reward candidate ${name}: old rows equal frozen query plus only independently expected J-POINT additions`, () => {
    const db = fullSchema();
    try {
      const models = db.transaction(() =>
        specs.map((spec, index) => ({ spec, row: seed(db, spec, index + 1) })),
      )();
      for (const policyEnabled of [true, false]) {
        db.run(
          "UPDATE dataset_snapshot_policies SET unit_scope=? WHERE parser_name='myjcb-jpoint-balance' AND dataset='jpoint-balance'",
          [policyEnabled ? "unit" : "run"],
        );
        const old = drain(db, 37, true);
        const expected = newestFirst([
          ...old,
          ...models.filter(({ spec }) => expectedPoint(spec, policyEnabled)).map(({ row }) => row),
        ]);
        if (name === "scaled" && policyEnabled) expect(expected.length).toBeGreaterThan(500);
        // Against the read e8f455ed9 shipped, which already filtered the total
        // account, the current read drops only totals the rule refuses (one
        // with text after a NUL) and moves nothing else.
        const shippedRows = shipped(db, 5000);
        expect(current(db, 5000)).toEqual(
          newestFirst(shippedRows).filter(
            (row) =>
              row.parser_name !== "myjcb-jpoint-balance" || TOTAL_ACCOUNT.test(row.source_account),
          ),
        );
        if (name === "scaled")
          expect(
            shippedRows.filter(
              (row) =>
                row.parser_name === "myjcb-jpoint-balance" &&
                !TOTAL_ACCOUNT.test(row.source_account),
            ).length,
          ).toBeGreaterThan(0);
        expect(
          current(db, 5000).filter((row) => row.parser_name !== "myjcb-jpoint-balance"),
        ).toEqual(newestFirst(old));
        for (const limit of [1, 7, 37, 500]) {
          expect(current(db, limit)).toEqual(expected.slice(0, limit)); // One-row drains cover the random stores; scaled stores use native bounded pages.
          if (specs.length < 500 || limit >= 37) expect(drain(db, limit)).toEqual(expected);
        }
      }
    } finally {
      db.close();
    }
  });
test("reward candidate plan on real CORE views preserves indexed probes without statistics", () => {
  const db = fullSchema();
  try {
    db.transaction(() =>
      Array.from({ length: 4 }, () => CASES)
        .flat()
        .forEach((spec, index) => seed(db, spec, index + 1)),
    )();
    expect(db.query("SELECT name FROM sqlite_master WHERE name='sqlite_stat1'").get()).toBeNull();
    const plan = (sql: string, args: readonly (string | number)[]) =>
      db
        .query<{ id: number; parent: number; detail: string }, SQLQueryBindings[]>(
          "EXPLAIN QUERY PLAN " + sql,
        )
        .all(...args);
    const q = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 500);
    const old = plan(FROZEN_REWARD_CANDIDATE_QUERY.sql, [
      REWARD_PROMOTION_RELEASE,
      500,
      ...FROZEN_REWARD_CANDIDATE_QUERY.scopeBindings,
    ]);
    const nodes = plan(q.sql, q.bindings),
      fresh = nodes.map((row) => row.detail);
    const scans = (steps: string[]) => steps.filter((step) => /^SCAN /u.test(step));
    expect(scans(old.map((row) => row.detail))).toEqual(["SCAN b"]);
    const named = (detail: string) => {
      const found = nodes.filter((row) => row.detail === detail);
      expect(found).toHaveLength(1);
      return found[0]!;
    };
    const children = (id: number) => nodes.filter((row) => row.parent === id);
    const coroutine = (parent: number) => {
      const rows = children(parent).filter((row) =>
        /^CO-ROUTINE \(subquery-\d+\)$/u.test(row.detail),
      );
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };
    const history = named("CO-ROUTINE jpoint_histories"),
      historyWindow = coroutine(history.id);
    const distinct = named("CO-ROUTINE jpoint_history_distinct");
    expect(distinct.parent).toBe(historyWindow.id);
    const membershipWindow = coroutine(distinct.id);
    const totals = named("MATERIALIZE jpoint_totals"),
      totalWindow = coroutine(totals.id);
    expect(history.parent).toBe(totals.parent);
    expect(nodes.find((row) => row.id === history.parent)?.detail).toMatch(
      /^CORRELATED SCALAR SUBQUERY \d+$/u,
    );
    const windowScan = (node: typeof history, parent: number) => {
      const detail = "SCAN " + node.detail.slice("CO-ROUTINE ".length);
      expect(nodes.filter((row) => row.detail === detail)).toEqual([
        expect.objectContaining({ parent }),
      ]);
      return detail;
    };
    const derivedScans = [
      windowScan(membershipWindow, distinct.id),
      "SCAN h",
      windowScan(historyWindow, history.id),
      windowScan(totalWindow, totals.id),
    ];
    expect(named("SCAN h").parent).toBe(historyWindow.id);
    // The unit-scope policy probes search by (source_id, dataset) since
    // migration 0108's index, and the candidate walk starts from the rule
    // parsers' publications (ADR 0129, amendment 2026-12-24): nothing scans.
    expect(scans(fresh).filter((step) => !derivedScans.includes(step))).toEqual([]);
    expect(
      named("SEARCH pub USING COVERING INDEX idx_published_parse_runs_parser (parser_name=?)")
        .parent,
    ).toBe(0);
    expect(
      fresh.filter((step) =>
        step.startsWith(
          "SEARCH unit_policy USING INDEX idx_dataset_snapshot_policies_source_dataset",
        ),
      ),
    ).toHaveLength(3);
    expect(fresh.filter((step) => /USING AUTOMATIC/u.test(step))).toEqual([
      "SEARCH h USING AUTOMATIC PARTIAL COVERING INDEX (parse_run_id=? AND history_rank=?)",
      "SEARCH t USING AUTOMATIC PARTIAL COVERING INDEX (total_rank=? AND reported_total=? AND fetch_run_id=? AND holding_account=?)",
    ]);
    for (const row of nodes.filter((row) => /USING AUTOMATIC/u.test(row.detail)))
      expect(row.parent).toBe(history.parent);
    for (const window of [membershipWindow, totalWindow]) {
      const detail = children(window.id).map((row) => row.detail);
      expect(detail).toContain(
        "SEARCH a USING INDEX idx_fetch_artifacts_source_dataset_time (source_id=?)",
      );
      expect(detail).toContain(
        "SEARCH p USING COVERING INDEX idx_parse_runs_artifact (fetch_artifact_id=? AND parser_name=?)",
      );
      expect(detail).toContain(
        "SEARCH pub USING COVERING INDEX published_parse_runs_run (parse_run_id=?)",
      );
      expect(detail).toContain("SEARCH b USING INDEX idx_bal_obs_parse_run (parse_run_id=?)");
    }
    expect(
      fresh.some((step) =>
        /^SEARCH e USING INDEX idx_fetch_artifacts_run_role \(fetch_run_id=\? AND artifact_role=\?\)/u.test(
          step,
        ),
      ),
    ).toBe(true);
    expect(
      fresh.some((step) => /^SEARCH claimed USING INDEX reward_bucket_claims_v2_fact/u.test(step)),
    ).toBe(true);
    expect(
      fresh.some((step) =>
        /^SEARCH ur USING INDEX idx_fetch_unit_reports_one_terminal/u.test(step),
      ),
    ).toBe(true);
    expect(
      fresh.some((step) =>
        /^SEARCH s EXISTS USING COVERING INDEX sqlite_autoindex_fetch_run_seals_1/u.test(step),
      ),
    ).toBe(true);

    expect(fresh.filter((step) => /^SCAN (?:a|e|u|ur|claimed|pub|p|seal|s)\b/u.test(step))).toEqual(
      [],
    );
  } finally {
    db.close();
  }
});

/** `window` is a complete claim of another coverage mode; `history-only-partial`
 * is a capture with a partial history and no total. Neither is drawn by the
 * randomized cases below. */
type HistoryMode =
  | "complete"
  | "partial"
  | "failed"
  | "mismatch"
  | "window"
  | "history-only-partial";
function seedHistoryCapture(
  store: QualityStore,
  index: number,
  conn: string,
  mode: HistoryMode,
  /** The stored account of each acquisition row, from the parser's own. */
  account: (parsed: string) => string = (parsed) => parsed,
): number[] {
  const at = new Date(Date.UTC(2099, 0, 1, 0, 0, index)).toISOString();
  const withTotal = mode !== "history-only-partial";
  const capture = store.run({
    source: "myjcb",
    at,
    units: {
      ...(withTotal ? { [`${conn}:j-point`]: { outcome: "success" as const } } : {}),
      [`${conn}:j-point-history`]: { outcome: mode === "failed" ? "failed" : "success" },
    },
    artifacts: [
      ...(withTotal
        ? [
            {
              key: `${conn}/jpoint-balance.json`,
              dataset: "jpoint-balance",
              unit: `${conn}:j-point`,
            },
          ]
        : []),
      {
        key: `${conn}/jpoint-history.json`,
        dataset: "jpoint-history",
        unit: `${conn}:j-point-history`,
      },
    ],
  });
  const historyArtifact = capture.artifacts[withTotal ? 1 : 0]!;
  const insert = (
    parse: number,
    account: string,
    metric: string,
    amount: string,
    extra = "{}",
    instrument = "J_POINT",
  ) =>
    (
      store.db
        .query(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json)
      VALUES(?,?,?,?,0,?,?,'json:synthetic',?) RETURNING id`)
        .get(parse, account, metric, amount, instrument, at, extra) as { id: number }
    ).id;
  if (withTotal) {
    const totalParse = store.parse(capture.artifacts[0]!, "myjcb-jpoint-balance", {
      kind: "published",
      version: "1.0.1",
    });
    if (totalParse === null) throw new Error("synthetic_total_parse_missing");
    const totalFact = insert(
      totalParse,
      `myjcb:${conn}:j-point:total`,
      "displayed_jpoint_total",
      mode === "mismatch" ? "200" : "100",
    );
    claim(
      store.db,
      {
        id: totalFact,
        parse_run_id: totalParse,
        parser_name: "myjcb-jpoint-balance",
        source_id: "myjcb",
      },
      REWARD_PROMOTION_RELEASE,
    );
  }
  if (mode === "failed") return [];
  const data = syntheticJPointHistory();
  const observed = data.rows.length * 4;
  const historyParse = store.parse(historyArtifact, myJcbJPointHistory.name, {
    kind: "published",
    version: myJcbJPointHistory.version,
    ...(mode === "window"
      ? {}
      : {
          claim: {
            completeness:
              mode === "partial" || mode === "history-only-partial" ? "partial" : "complete",
            observed,
          },
        }),
  });
  if (historyParse === null) throw new Error("synthetic_history_parse_missing");
  if (mode === "window")
    store.db.run(
      `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,
        evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count)
       VALUES(?,?,?,'window','complete',1,?,'[]','coverage-v1',NULL,'not-applicable','success',0)`,
      [
        historyParse,
        `claim-${historyParse}`,
        `myjcb/jpoint-history/unit=${conn}:j-point-history`,
        observed,
      ],
    );
  const parsed = myJcbJPointHistory.parse(new TextEncoder().encode(JSON.stringify(data)), {
    id: historyArtifact,
    sourceId: "myjcb",
    dataset: "jpoint-history",
    artifactKey: `${conn}/jpoint-history.json`,
    fetchUnitKey: `${conn}:j-point-history`,
    mime: "application/json",
    url: null,
    fetchedAt: at,
    sha256: "a".repeat(64),
    runStatus: "success",
    runFailureCount: 0,
  });
  const ids: number[] = [];
  for (const row of parsed.observations) {
    if (row.kind !== "balance") throw new Error("synthetic_history_kind_invalid");
    const id = insert(
      historyParse,
      account(row.sourceAccount),
      row.metric,
      row.amountText!,
      JSON.stringify(row.extra),
    );
    if (row.metric === "jpoint_acquisition_remaining") ids.push(id);
  }
  return mode === "complete" ? ids : [];
}
for (const randomSeed of [null, 1, 2, 3, 4])
  test(`real acquisition history candidate membership and bounded work: ${randomSeed ?? "scaled"}`, () => {
    const store = new QualityStore();
    try {
      const next = random(randomSeed ?? 1),
        expected = new Map<string, number[]>();
      const connections = randomSeed === null ? 8 : 4,
        captures = randomSeed === null ? 20 : 12;
      let index = 0;
      // One transaction for the seed, as the candidate stores above write
      // theirs; the rows, triggers and constraint checks are the same.
      store.db.transaction(() => {
        for (let c = 0; c < connections; c++)
          for (let n = 0; n < captures; n++) {
            const conn = `synthetic-history-${c}`;
            const mode: HistoryMode =
              randomSeed === null
                ? "complete"
                : (["complete", "partial", "failed", "mismatch"] as const)[Math.floor(next() * 4)]!;
            expected.set(conn, seedHistoryCapture(store, ++index, conn, mode));
          }
      })();
      // A native legacy family is present in the same CORE store. Its exact
      // candidate bytes remain the frozen query's, not a restated expectation.
      const legacyRun = store.run({
        source: "v-point",
        at: "2099-02-01T00:00:00.000Z",
        artifacts: [{ key: "legacy.json", dataset: "balance-info" }],
      });
      const legacyParse = store.parse(legacyRun.artifacts[0]!, "v-point-balance-info", {
        kind: "published",
      });
      if (legacyParse === null) throw new Error("synthetic_legacy_parse_missing");
      store.db
        .query(
          "INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json) VALUES(?,'v-point:regular:0','available_point_bucket','1000',0,'V_POINT','2099-02-01T00:00:00.000Z','json:synthetic','{}')",
        )
        .run(legacyParse);
      const old = frozen(store.db, 5000),
        actual = current(store.db, 5000);
      expect(actual.filter((row) => row.parser_name !== myJcbJPointHistory.name)).toEqual(
        newestFirst(old),
      );
      expect(actual).toEqual(newestFirst(actual));
      expect(actual.map((row) => row.id).sort((a, b) => a - b)).toEqual(
        [...old.map((row) => row.id), ...[...expected.values()].flat()].sort((a, b) => a - b),
      );
      for (const limit of [1, 7, 37, 500]) {
        expect(current(store.db, limit)).toEqual(actual.slice(0, limit));
        expect(drain(store.db, limit)).toEqual(actual);
      }
      // Identity probes count input evaluations on this same SQLite engine;
      // they do not change ordering or selection. Each source history fact and
      // each distinct capture is processed once, not once per outer candidate.
      let facts = 0,
        ranks = 0;
      store.db.function("history_input_probe", (id: number) => {
        facts++;
        return id;
      });
      store.db.function("history_rank_probe", (id: number) => {
        ranks++;
        return id;
      });
      const q = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 5000);
      const measured = q.sql
        .replace(
          "SELECT DISTINCT p.id AS parse_run_id",
          "SELECT DISTINCT history_input_probe(p.id) AS parse_run_id",
        )
        .replace(
          "h.fetched_at DESC,h.artifact_id DESC,h.parse_run_id DESC",
          "h.fetched_at DESC,h.artifact_id DESC,history_rank_probe(h.parse_run_id) DESC",
        );
      expect(query(store.db, measured, q.bindings)).toEqual(actual);
      expect(facts).toBeLessThanOrEqual(index * 3);
      expect(ranks).toBeLessThanOrEqual(index);
      expect(facts).toBeGreaterThan(0);
      expect(ranks).toBeGreaterThan(0);
      expect(
        store.db.query("SELECT name FROM sqlite_master WHERE name='sqlite_stat1'").get(),
      ).toBeNull();
    } finally {
      store.db.close();
    }
  });
// The candidate's own claim check is mode-agnostic and looks only at the
// candidate's own parse run. Two history captures therefore depend on the
// shared cohort's complete-container check: a complete claim of another mode,
// and a later uncovered capture that would otherwise take the history rank of
// the covered capture its total belongs to.
test("history candidates follow the cohort's complete-container coverage check", () => {
  const store = new QualityStore();
  try {
    expect(seedHistoryCapture(store, 1, "synthetic-window", "window")).toEqual([]);
    const covered = seedHistoryCapture(store, 2, "synthetic-ranked", "complete");
    expect(covered).toHaveLength(3);
    expect(seedHistoryCapture(store, 3, "synthetic-ranked", "history-only-partial")).toEqual([]);
    const actual = current(store.db, 5000);
    expect(
      actual.filter((row) => row.parser_name === myJcbJPointHistory.name).map((row) => row.id),
    ).toEqual(covered);
    expect(actual.filter((row) => row.parser_name !== myJcbJPointHistory.name)).toEqual(
      frozen(store.db, 5000),
    );
    expect(drain(store.db, 1)).toEqual(actual);
  } finally {
    store.db.close();
  }
});

// The promotion rule's own account shape (`matches`), restated here so the
// expectation never reads the job's regular expression or its SQL.
const HISTORY_ACCOUNT = /^myjcb:[a-z0-9][a-z0-9-]{0,63}:j-point:acquired:\d{4}-\d{2}-\d{2}$/u;
/** History accounts the shipped GLOB `myjcb:*:j-point:acquired:????-??-??`
 * already admits; each maps the parser's own account of one acquisition. */
const ACCOUNT_VARIANTS: readonly ((parsed: string) => string)[] = [
  // Admitted by the rule.
  (parsed) => parsed,
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, `myjcb:${"a".repeat(64)}:`),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:0:"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:z-:"),
  // Digits only, not a calendar check: the rule takes the month as written.
  (parsed) => parsed.replace(/-\d{2}-\d{2}$/u, "-13-45"),
  // Refused by the rule: the date's digits.
  (parsed) => parsed.replace(/-(\d)\d-/u, "-$1a-"),
  (parsed) => parsed.replace(/\d{4}-\d{2}-\d{2}$/u, "????-??-??"),
  (parsed) => parsed.replace(/\d{4}-/u, "２０９９-"),
  // Refused by the rule: the connection's characters and length.
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb::"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:Synthetic:"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:a_b:"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:-bad:"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:a:b:"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, "myjcb:あ:"),
  (parsed) => parsed.replace(/^myjcb:[^:]+:/u, `myjcb:${"a".repeat(65)}:`),
  // Refused by the rule: text after a NUL, where SQLite's GLOB, `length` and
  // `substr` stop.
  (parsed) => `${parsed}\u0000x`,
];
// SQLite's GLOB stops at the first NUL, so the shipped read admits what follows it.
const SHIPPED_GLOB = /^myjcb:.*:j-point:acquired:.{4}-.{2}-.{2}(?:\0.*)?$/su;
test("the frozen J-POINT account read is the text e8f455ed9 shipped", () => {
  expect(createHash("sha256").update(FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY.sql).digest("hex")).toBe(
    FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY_SHA256,
  );
});
test("every account variant is one the shipped GLOB admits, and both kinds are drawn", () => {
  const parsed = "myjcb:synthetic-variant:j-point:acquired:2099-01-15";
  const accounts = ACCOUNT_VARIANTS.map((variant) => variant(parsed));
  for (const account of accounts) expect(SHIPPED_GLOB.test(account)).toBe(true);
  expect(accounts.filter((account) => HISTORY_ACCOUNT.test(account))).toHaveLength(5);
  expect(new Set(accounts).size).toBe(accounts.length);
});

/** `store.db` behind the D1 calls the promotion job makes. */
function d1(db: Database) {
  const prepare = (sql: string) => {
    let args: SQLQueryBindings[] = [];
    const statement = {
      bind: (...values: SQLQueryBindings[]) => {
        args = values;
        return statement;
      },
      first: async () => db.query(sql).get(...args) ?? null,
      all: async () => ({ results: db.query(sql).all(...args) }),
      write: () => ({ meta: { changes: db.query(sql).run(...args).changes } }),
    };
    return statement;
  };
  return {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) =>
      db.transaction(() => statements.map((statement) => statement.write()))(),
  } as unknown as D1Database;
}

// A row the candidate read selects but the rule refuses is never claimed, so
// it would stay a candidate for good and hold the READ capture at
// `reward_promotion_incomplete`. The parser writes only accounts the rule
// admits; this row is built by hand.
test("a history account the promotion rule refuses is never a candidate and holds up no READ capture", async () => {
  const store = new QualityStore();
  try {
    const promotable = seedHistoryCapture(store, 1, "synthetic-valid", "complete");
    expect(promotable).toHaveLength(3);
    const refused = seedHistoryCapture(store, 2, "synthetic-refused", "complete", (parsed) =>
      parsed.replace(/-(\d)\d-/u, "-$1a-"),
    );
    expect(refused).toHaveLength(3);
    // The shipped read selected them.
    expect(shipped(store.db, 5000).map((row) => row.id)).toEqual([...promotable, ...refused]);
    expect(current(store.db, 5000).map((row) => row.id)).toEqual(promotable);
    const db = d1(store.db);
    expect(await promoteRewardClaims(db, { now: "2099-03-01T00:00:00.000Z" })).toMatchObject({
      scanned: 3,
      promoted: 3,
      skipped: 0,
    });
    expect(await rewardPromotionPending(db)).toBe(false);
  } finally {
    store.db.close();
  }
});

// Narrowing proof against the read e8f455ed9 shipped: on the same store, the
// current read returns the shipped rows minus exactly the history rows whose
// account the rule refuses, in the same order and pages.
for (const randomSeed of [null, 1, 2, 3, 4])
  test(`history account filter keeps every admitted candidate and drops only refused ones: ${randomSeed ?? "scaled"}`, () => {
    const store = new QualityStore();
    try {
      const next = random(randomSeed ?? 1),
        latest = new Map<string, { ids: number[]; admitted: boolean }>();
      const connections = randomSeed === null ? 180 : 24,
        captures = randomSeed === null ? 2 : 3;
      let index = 0;
      store.db.transaction(() => {
        for (let c = 0; c < connections; c++)
          for (let n = 0; n < captures; n++) {
            const conn = `synthetic-account-${c}`;
            const mode: HistoryMode =
              randomSeed === null
                ? "complete"
                : (["complete", "complete", "partial", "mismatch"] as const)[
                    Math.floor(next() * 4)
                  ]!;
            const variant =
              randomSeed === null
                ? ACCOUNT_VARIANTS[index % ACCOUNT_VARIANTS.length]!
                : ACCOUNT_VARIANTS[Math.floor(next() * ACCOUNT_VARIANTS.length)]!;
            const ids = seedHistoryCapture(store, ++index, conn, mode, variant);
            // Only the newest capture of a connection is its cohort.
            latest.set(conn, {
              ids,
              admitted: HISTORY_ACCOUNT.test(variant(`myjcb:${conn}:j-point:acquired:2099-01-15`)),
            });
          }
      })();
      const legacyRun = store.run({
        source: "v-point",
        at: "2099-02-01T00:00:00.000Z",
        artifacts: [{ key: "legacy.json", dataset: "balance-info" }],
      });
      const legacyParse = store.parse(legacyRun.artifacts[0]!, "v-point-balance-info", {
        kind: "published",
      });
      if (legacyParse === null) throw new Error("synthetic_legacy_parse_missing");
      store.db
        .query(
          "INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json) VALUES(?,'v-point:regular:0','available_point_bucket','1000',0,'V_POINT','2099-02-01T00:00:00.000Z','json:synthetic','{}')",
        )
        .run(legacyParse);
      const old = shipped(store.db, 5000),
        actual = current(store.db, 5000);
      const history = (row: Candidate) => row.parser_name === myJcbJPointHistory.name;
      expect(actual).toEqual(
        newestFirst(old).filter((row) => !history(row) || HISTORY_ACCOUNT.test(row.source_account)),
      );
      const dropped = old.filter((row) => !actual.some((kept) => kept.id === row.id));
      expect(
        dropped.every((row) => history(row) && !HISTORY_ACCOUNT.test(row.source_account)),
      ).toBe(true);
      // The kept history candidates are exactly the admitted newest cohorts,
      // decided from the seed and not from either read.
      const admitted = [...latest.values()].filter((capture) => capture.admitted);
      const kept = actual.filter(history).map((row) => row.id);
      expect(kept.sort((a, b) => a - b)).toEqual(
        admitted.flatMap((capture) => capture.ids).sort((a, b) => a - b),
      );
      expect(dropped.length).toBeGreaterThan(0);
      expect(actual.filter(history).length).toBeGreaterThan(0);
      if (randomSeed === null) expect(old.length).toBeGreaterThan(500);
      for (const limit of [1, 7, 37, 500]) {
        expect(current(store.db, limit)).toEqual(actual.slice(0, limit));
        if (randomSeed !== null || limit >= 37) expect(drain(store.db, limit)).toEqual(actual);
      }
      expect(
        store.db.query("SELECT name FROM sqlite_master WHERE name='sqlite_stat1'").get(),
      ).toBeNull();
    } finally {
      store.db.close();
    }
  });

test("the read keeps the shipped plan but for its start, on real CORE views without statistics", () => {
  const store = new QualityStore();
  const legacyStore = fullSchema();
  try {
    store.db.transaction(() => {
      ACCOUNT_VARIANTS.forEach((variant, index) =>
        seedHistoryCapture(store, index + 1, `synthetic-plan-${index}`, "complete", variant),
      );
    })();
    legacyStore.transaction(() =>
      CASES.forEach((spec, index) => {
        seed(legacyStore, spec, index + 1);
      }),
    )();
    for (const db of [store.db, legacyStore]) {
      expect(db.query("SELECT name FROM sqlite_master WHERE name='sqlite_stat1'").get()).toBeNull();
      // Node ids are bytecode addresses, which the added terms shift; each
      // step is compared with the steps above it.
      const plan = (sql: string, args: readonly (string | number)[]) => {
        const nodes = db
          .query<{ id: number; parent: number; detail: string }, SQLQueryBindings[]>(
            "EXPLAIN QUERY PLAN " + sql,
          )
          .all(...args);
        const byId = new Map(nodes.map((node) => [node.id, node]));
        const path = (node: (typeof nodes)[number]): string => {
          const above = byId.get(node.parent);
          return above === undefined ? node.detail : `${path(above)} > ${node.detail}`;
        };
        return nodes.map(path);
      };
      const without = (steps: string[], removed: string[]) => {
        const rest = [...removed];
        return steps.filter((step) => {
          const at = rest.indexOf(step);
          if (at !== -1) rest.splice(at, 1);
          return at === -1;
        });
      };
      const q = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 500);
      const old = plan(FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY.sql, [
        REWARD_PROMOTION_RELEASE,
        500,
        ...FROZEN_JPOINT_ACCOUNT_CANDIDATE_QUERY.scopeBindings,
      ]);
      // The account terms are filters on the row already read. Only the start
      // moved (ADR 0129, amendment 2026-12-24): from every balance row to the
      // rule parsers' publications, whose rows are then sorted by id. Every
      // other search, index and materialization stays as shipped.
      const fresh = plan(q.sql, q.bindings);
      expect(old.length).toBeGreaterThan(10);
      expect(without(old, fresh)).toEqual([
        "SCAN b",
        "SEARCH pub USING COVERING INDEX published_parse_runs_run (parse_run_id=?)",
      ]);
      expect(without(fresh, old)).toEqual([
        "SEARCH pub USING COVERING INDEX idx_published_parse_runs_parser (parser_name=?)",
        "SEARCH b USING INDEX idx_bal_obs_parse_run (parse_run_id=?)",
        "USE TEMP B-TREE FOR ORDER BY",
      ]);
    }
  } finally {
    store.db.close();
    legacyStore.close();
  }
});

// bun:sqlite takes longer patterns than D1, which refuses a GLOB pattern over
// 50 bytes as "too complex" and so fails the whole read.
test("every GLOB pattern of the candidate read fits D1's pattern length limit", () => {
  const q = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1);
  const patterns = [...q.sql.matchAll(/GLOB (?:'([^']*)'|\?(\d+))/gu)].map(
    ([, literal, index]) => literal ?? String(q.bindings[Number(index) - 1]),
  );
  expect(patterns).toContain("[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]");
  for (const pattern of patterns)
    expect(new TextEncoder().encode(pattern).byteLength).toBeLessThanOrEqual(50);
});
