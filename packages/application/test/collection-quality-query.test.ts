// The collection quality query (src/query/collection-quality.ts, ADR 0045)
// over the synthetic CORE store of packages/read-model: the jobs and sources it
// enumerates from configuration and stored state, the reason each stored state
// gives, and the wire contract every answer meets. Every key, run id, unit and
// time is invented; no amount or provider text is written.
import type { SQLQueryBindings } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "bun:test";
import { MAX_RUN_IDS } from "../../collection/src/schedule-result.ts";
import { validApiResponse } from "../../observation-shared/src/api-validation.ts";
import { validCollectionQualityCells } from "../../observation-shared/src/collection-quality-contract.ts";
import type { CellQualityRow } from "../../read-model/src/collection-quality.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import { fullCoreSchema } from "../../read-model/test/card-usage-scale-fixture.ts";
import { QualityStore } from "../../read-model/test/collection-quality-fixture.ts";
import { COLLECTOR_SOURCE_IDS } from "../src/collection/descriptors.ts";
import {
  cell,
  cellFreshness,
  CollectionQualityLimitError,
  freshnessAsOf,
  queryCollectionQualityCells,
  queryCollectionQualitySummary,
  safeCode,
  SCHEDULE_COLLECTOR_SOURCES,
  scheduleCollectors,
  sourceCollectors,
  sourceJobSources,
  waitOfSource,
} from "../src/query/collection-quality.ts";
import { collectionFreshness } from "../../domain/src/collection-freshness.ts";

/** Every age is counted to this instant (collection-freshness-v1); after every synthetic capture. */
const AS_OF = "2099-03-01T00:00:00.000Z";

const JOBS = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../config/alarm-jobs.json"), "utf8"),
) as { id: string; source: string | null; kind: string }[];

// The first store pays the one-time CORE schema build (schema-template.ts,
// every migration in order), which crosses the 5 s default of the first hook
// or test that builds one on a loaded runner. Pay it here, outside their budgets.
beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

/**
 * The terminal source a collector declares in its shared-run module, read as
 * text: importing a Worker's module here would pull its runtime types into
 * this package's type check.
 */
function declaredSource(workspace: string, constant: string): string {
  const text = readFileSync(
    join(import.meta.dir, `../../../services/${workspace}/src/shared-run.ts`),
    "utf8",
  );
  const match = new RegExp(`export const ${constant} = "([a-z0-9-]+)";`, "u").exec(text);
  if (match === null) throw new Error(`${workspace} declares no ${constant}`);
  return match[1]!;
}

function executor(store: QualityStore): SqlExecutor {
  return {
    all: async <T>(sql: string, args: readonly unknown[]) =>
      store.db.query(sql).all(...(args as SQLQueryBindings[])) as T[],
    first: async <T>(sql: string, args: readonly unknown[]) =>
      (store.db.query(sql).get(...(args as SQLQueryBindings[])) as T | null) ?? null,
  };
}

describe("which collectors a job runs, from configuration", () => {
  test("every configured job with a source names collector sources CORE registers", () => {
    for (const job of JOBS) {
      const collectors = scheduleCollectors(job.source);
      if (job.source === null) expect(collectors).toEqual([]);
      else expect(collectors.length).toBeGreaterThan(0);
      for (const collector of collectors)
        expect(Object.hasOwn(COLLECTOR_SOURCE_IDS, collector)).toBe(true);
    }
  });

  test("the aliases are only the jobs whose source is not a collector source, as the collectors name themselves", () => {
    for (const source of Object.keys(SCHEDULE_COLLECTOR_SOURCES)) {
      expect(Object.hasOwn(COLLECTOR_SOURCE_IDS, source)).toBe(false);
      expect(JOBS.some((job) => job.source === source)).toBe(true);
    }
    expect(SCHEDULE_COLLECTOR_SOURCES).toEqual({
      vpoint: [declaredSource("collector-vpoint", "VPOINT_SOURCE")],
      // The app API collector retired on 2026-12-23; its disabled job remains.
      "vpoint-pay": ["v-point-pay"],
    });
  });

  test("a CORE source's collectors are the registration map's entries for it", () => {
    expect(sourceCollectors("v-point-pay")).toEqual(["v-point-pay", "v-point-pay-email"]);
    expect(sourceCollectors("global-pass")).toEqual(["prestia-globalpass"]);
    expect(sourceCollectors("paypay")).toEqual([]);
  });

  test("a CORE source's jobs are exactly the configured jobs whose collectors register under it", () => {
    for (const source of new Set(Object.values(COLLECTOR_SOURCE_IDS))) {
      const own = sourceCollectors(source);
      const expected = JOBS.filter((job) =>
        scheduleCollectors(job.source).some((collector) => own.includes(collector)),
      ).map((job) => job.source!);
      const named = sourceJobSources(source);
      for (const job of expected) expect(named, source).toContain(job);
      // Any other name is one of the source's own collectors, which no job uses yet.
      for (const job of named)
        expect(expected.includes(job) || own.includes(job), source).toBe(true);
    }
    expect(sourceJobSources("v-point")).toEqual(["v-point", "vpoint"]);
    expect(sourceJobSources("smbc-bank")).toEqual(["smbc-direct"]);
  });

  test("only safe codes pass through", () => {
    expect(safeCode("parser_rejected")).toBe("parser_rejected");
    expect(safeCode("Some provider text")).toBe("unclassified");
    expect(safeCode("collection-unit-failed")).toBe("collection_unit_failed");
    expect(safeCode("human-required")).toBe("human_required");
    expect(safeCode("-leading-hyphen")).toBe("unclassified");
    expect(safeCode(null)).toBeNull();
  });
});

describe("the summary", () => {
  let store: QualityStore;
  let vpassRun: number;

  beforeAll(() => {
    store = new QualityStore();
    vpassRun = store.run({
      source: "vpass",
      at: "2099-01-02T00:00:00Z",
      artifacts: [{ key: "evidence.json", dataset: null }],
    }).run;
    store.occurrence("vpass", {
      nominalAt: "2099-01-02T21:00:00.000Z",
      status: "failed",
      failureCode: "human_required",
      runIds: ["run-a", "run-b", "run-c"],
    });
    store.terminal({ source: "vpass", runId: "run-a", outcome: "success", fetchRun: vpassRun });
    store.terminal({
      source: "vpass",
      runId: "run-b",
      outcome: "partial",
      coverage: "partial",
      blockedCode: "registration_refused",
    });
    store.lease("vpass", "2099-01-02T21:00:01.000Z");
    // V Point is scheduled as `vpoint`; its terminal names `v-point`.
    store.occurrence("vpoint", {
      nominalAt: "2099-01-02T21:15:00.000Z",
      status: "completed",
      runIds: ["run-v"],
    });
    store.terminal({
      source: "v-point",
      runId: "run-v",
      outcome: "success",
      stage: { state: "retryable", failureCode: "operation_budget" },
    });
    store.occurrence("myjcb", {
      nominalAt: "2099-01-02T21:00:00.000Z",
      status: "uncertain",
      failureCode: "dispatch_uncertain",
    });
    store.occurrence("sbi-vc-keepalive", {
      nominalAt: "2099-01-02T21:15:00.000Z",
      status: "failed",
      failureCode: "manual_agreement_required",
    });
  });

  test("names every job and source, and is the wire contract", async () => {
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    expect(validApiResponse("/api/collection-quality", summary)).toBe(true);
    const placed = [
      ...summary.sources.flatMap((source) => source.schedules.map((job) => job.id)),
      ...summary.otherSchedules.map((job) => job.id),
    ].sort();
    expect(placed).toEqual(JOBS.map((job) => job.id).sort());
    expect(summary.otherSchedules.map((job) => job.id)).toEqual(["processor-tick"]);
    const visible = store.all<{ id: string }>("SELECT id FROM observation_sources ORDER BY id");
    expect(summary.sources.map((source) => source.sourceId)).toEqual(visible.map((row) => row.id));
  });

  test("a failed receipt, its runs where CORE has them and the lease; no dataset is withheld since ADR 0083", async () => {
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    const vpass = summary.sources.find((source) => source.sourceId === "vpass")!;
    expect(vpass.collectors).toEqual(["vpass"]);
    expect(vpass.schedules).toHaveLength(1);
    expect(vpass.schedules[0]).toMatchObject({
      id: "vpass",
      kind: "collection",
      enabled: true,
      leaseStartedAt: "2099-01-02T21:00:01.000Z",
      latest: { status: "failed", failureCode: "human_required" },
    });
    expect(vpass.schedules[0]!.latest!.terminals).toEqual([
      {
        collector: "vpass",
        outcome: "success",
        coverage: "complete",
        registration: "registered",
        failureCode: null,
        blockedCode: null,
        fetchRunId: vpassRun,
      },
      {
        collector: "vpass",
        outcome: "partial",
        coverage: "partial",
        registration: "blocked",
        failureCode: null,
        blockedCode: "registration_refused",
        fetchRunId: null,
      },
      {
        collector: "vpass",
        outcome: null,
        coverage: null,
        registration: "unrecorded",
        failureCode: null,
        blockedCode: null,
        fetchRunId: null,
      },
    ]);
    expect(vpass.unregistered).toEqual([
      {
        collector: "vpass",
        failureCode: null,
        blockedCode: "registration_refused",
        runs: 1,
        newestSeenAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
    expect(vpass.latestFetchRun).toMatchObject({ id: vpassRun, succeeded: true });
    expect(vpass.reasons).toEqual([
      "occurrence_failed",
      "user_action_required",
      "lease_held",
      "terminal_unrecorded",
      "terminal_registration_blocked",
      "acquisition_partial",
      "coverage_partial",
      "unregistered_terminals",
    ]);
  });

  test("a job whose source differs from its collector still reaches its runs", async () => {
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    const vpoint = summary.sources.find((source) => source.sourceId === "v-point")!;
    expect(vpoint.schedules.map((job) => job.id)).toEqual(["vpoint"]);
    expect(vpoint.schedules[0]!.latest!.terminals).toEqual([
      {
        collector: "v-point",
        outcome: "success",
        coverage: "complete",
        registration: "pending",
        failureCode: null,
        blockedCode: "operation_budget",
        fetchRunId: null,
      },
    ]);
    expect(vpoint.reasons).toEqual([
      "terminal_registration_pending",
      "unregistered_terminals",
      "no_registered_run",
    ]);
  });

  test("stopped, unsupported, never-run and collector-less sources each say so", async () => {
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    const reasons = (id: string) =>
      summary.sources.find((source) => source.sourceId === id)!.reasons;
    expect(reasons("smbc-bank")).toEqual(["schedule_unsupported", "no_registered_run"]);
    expect(reasons("prestia")).toEqual(["schedule_disabled", "no_registered_run"]);
    expect(reasons("sony-bank")).toEqual(["schedule_never_ran", "no_registered_run"]);
    expect(reasons("myjcb")).toEqual(["occurrence_uncertain", "no_registered_run"]);
    // A pending provider terms agreement waits for the owner, not for a retry.
    expect(reasons("sbi-vc-trade")).toEqual(
      expect.arrayContaining(["occurrence_failed", "user_action_required"]),
    );
    expect(reasons("paypay")).toEqual(["no_collector", "no_registered_run"]);
    // The V Point Pay app job is unsupported; its e-mail path has no job.
    const pay = summary.sources.find((source) => source.sourceId === "v-point-pay")!;
    expect(pay.collectors).toEqual(["v-point-pay", "v-point-pay-email"]);
    expect(pay.schedules.map((job) => [job.id, job.enabled, job.supported])).toEqual([
      ["vpoint-pay", false, false],
    ]);
  });

  test("the cells route reads the same wait for every source as the summary", async () => {
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    const waits = new Set<string>();
    for (const source of summary.sources) {
      const wait = await waitOfSource(executor(store), source.sourceId);
      waits.add(String(wait));
      // The summary's state is the policy's for its own capture and the cells' wait.
      expect(source.freshness, source.sourceId).toEqual(
        collectionFreshness(
          source.latestFetchRun?.completedAt ?? null,
          summary.freshnessAsOf.date,
          wait,
        ),
      );
    }
    // The store above has each kind of wait, so the comparison is not vacuous.
    expect([...waits].sort()).toEqual(["disabled", "human-required", "null"]);
  });

  test("each source with a collector carries the provider's data types; others carry none", async () => {
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    expect(summary.dataTypesVersion).toBe("provider-data-types-v1");
    const of = (id: string) => summary.sources.find((source) => source.sourceId === id)!.dataTypes;
    expect(of("sbi-securities")).toContainEqual({
      type: "income",
      status: "partial",
      parsers: ["sbi-income-payments"],
      issue: 1236,
    });
    expect(of("vpass")).toContainEqual({
      type: "card_usage",
      status: "collected",
      parsers: ["vpass-statement-page"],
      issue: null,
    });
    expect(of("paypay")).toBeNull();
    // The contract refuses an entry its status does not allow, and a type twice.
    const sbi = summary.sources.find((source) => source.sourceId === "sbi-securities")!;
    const withTypes = (dataTypes: unknown) => ({
      ...summary,
      sources: summary.sources.map((source) => (source === sbi ? { ...sbi, dataTypes } : source)),
    });
    const income = { type: "income", status: "not_collected", parsers: [], issue: 446 };
    expect(validApiResponse("/api/collection-quality", withTypes([income]))).toBe(true);
    for (const wrong of [
      [{ ...income, issue: null }],
      [{ ...income, status: "collected" }],
      [{ ...income, status: "partial" }],
      [{ ...income, status: "collected", parsers: ["sbi-income"], issue: 446 }],
      [income, income],
      [],
    ])
      expect(validApiResponse("/api/collection-quality", withTypes(wrong))).toBe(false);
  });

  test("more jobs than the bound are refused, never cut", async () => {
    const crowded = new QualityStore();
    for (let index = 0; index < 200; index += 1)
      crowded.db.run(
        `INSERT INTO collection_schedules(id,source,kind,enabled,supported,timezone,pattern_json,updated_at,updated_by)
         VALUES(?,NULL,'processor',0,1,'UTC','{"kind":"interval","minutes":60}','2099-01-01T00:00:00.000Z','synthetic')`,
        [`synthetic-${index}`],
      );
    await expect(
      queryCollectionQualitySummary(executor(crowded), { asOf: AS_OF }),
    ).rejects.toBeInstanceOf(CollectionQualityLimitError);
  });

  test("more visible sources than the bound are refused, never cut", async () => {
    const crowded = new QualityStore();
    const visible = crowded.all<{ n: number }>("SELECT count(*) AS n FROM observation_sources")[0]!
      .n;
    for (let index = visible; index <= 200; index += 1)
      crowded.db.run(
        "INSERT INTO sources(id,provider,display_name) VALUES(?,'Synthetic','Synthetic source')",
        [`synthetic-source-${index}`],
      );
    expect(crowded.all<{ n: number }>("SELECT count(*) AS n FROM observation_sources")[0]!.n).toBe(
      201,
    );
    await expect(
      queryCollectionQualitySummary(executor(crowded), { asOf: AS_OF }),
    ).rejects.toBeInstanceOf(CollectionQualityLimitError);
  });
});

describe("the cells of a source", () => {
  test("GLOBAL PASS: current, older-current, refused and waiting months, with their reasons", async () => {
    const s = new QualityStore();
    const month = (value: string) => ({
      key: `activity-${value}.html`,
      dataset: "globalpass-activity",
    });
    const first = s.run({
      source: "global-pass",
      at: "2099-02-01T00:00:00Z",
      artifacts: [month("2099-01"), month("2098-12")],
    });
    for (const artifact of first.artifacts)
      s.parse(artifact, "global-pass-activity", { kind: "published" });
    const second = s.run({
      source: "global-pass",
      at: "2099-02-02T00:00:00Z",
      artifacts: [month("2099-01"), month("2098-12"), month("2098-11")],
    });
    s.parse(second.artifacts[0]!, "global-pass-activity", { kind: "published" });
    s.parse(second.artifacts[1]!, "global-pass-activity", { kind: "pending" });
    s.parse(second.artifacts[2]!, "global-pass-activity", {
      kind: "failed",
      code: "parser_rejected",
    });
    const page = await queryCollectionQualityCells(executor(s), {
      sourceId: "global-pass",
      offset: 0,
      asOf: AS_OF,
    });
    expect(validApiResponse("/api/collection-quality/global-pass", page)).toBe(true);
    // The answer belongs to the path's source only.
    expect(validApiResponse("/api/collection-quality/vpass", page)).toBe(false);
    expect(page!.latestFetchRun).toMatchObject({ id: second.run, succeeded: true });
    expect(
      page!.cells.map((entry) => [
        entry.period.value,
        entry.state,
        entry.reasons,
        entry.current?.capturedAt ?? null,
      ]),
    ).toEqual([
      [
        "2099-01",
        "current",
        [
          "identity_not_recorded",
          "published_without_observations",
          "retention_not_assessed",
          "coverage_not_recorded",
        ],
        "2099-02-02T00:00:00.000Z",
      ],
      [
        "2098-12",
        "older-current",
        ["retention_not_assessed", "parse_pending", "newer_capture_not_current"],
        "2099-02-01T00:00:00.000Z",
      ],
      [
        "2098-11",
        "no-current",
        ["retention_not_assessed", "parser_rejected", "no_current_capture"],
        null,
      ],
    ]);
    expect(page!.cells[0]).toMatchObject({
      dataset: "globalpass-activity",
      parser: "global-pass-activity",
      unitKey: null,
      period: { kind: "activity-month", value: "2099-01", state: null },
      currentRule: "global-pass-month",
      newest: { fetchRunId: second.run, artifacts: 1, rawStored: 1, runSucceeded: true },
    });
    expect(page!.cells[2]!.newest.failureCodes).toEqual(["parser_rejected"]);
    expect(page!.coverage).toEqual({ limit: 500, truncated: false, nextOffset: null });
  });

  test("an unknown or invisible source has no cells; a long source is paged", async () => {
    const s = new QualityStore();
    expect(
      await queryCollectionQualityCells(executor(s), {
        sourceId: "no-such-source",
        offset: 0,
        asOf: AS_OF,
      }),
    ).toBeNull();
    expect(
      await queryCollectionQualityCells(executor(s), {
        sourceId: "kogane-synthetic",
        offset: 0,
        asOf: AS_OF,
      }),
    ).toBeNull();
    const empty = await queryCollectionQualityCells(executor(s), {
      sourceId: "vpass",
      offset: 0,
      asOf: AS_OF,
    });
    // No capture at all: no cells and no run, never an empty success.
    expect(empty).toMatchObject({ cells: [], latestFetchRun: null });
    expect(validCollectionQualityCells(empty)).toBe(true);
    s.run({
      source: "sony-bank",
      at: "2099-01-01T00:00:00Z",
      artifacts: Array.from({ length: 501 }, (_, index) => ({
        key: `page-${index}.json`,
        dataset: `yen-history-page-${String(index + 1).padStart(4, "0")}`,
      })),
    });
    const first = await queryCollectionQualityCells(executor(s), {
      sourceId: "sony-bank",
      offset: 0,
      asOf: AS_OF,
    });
    expect(first!.cells).toHaveLength(500);
    expect(first!.coverage).toEqual({ limit: 500, truncated: true, nextOffset: 500 });
    expect(first!.cells[0]).toMatchObject({
      parser: null,
      state: "no-current",
      newest: { parses: { notQueued: 1, notEligible: 0, published: 0 } },
      reasons: ["retention_not_assessed", "parse_not_queued", "no_current_capture"],
    });
    expect(validApiResponse("/api/collection-quality/sony-bank", first)).toBe(true);
    const rest = await queryCollectionQualityCells(executor(s), {
      sourceId: "sony-bank",
      offset: 500,
      asOf: AS_OF,
    });
    expect(rest!.cells).toHaveLength(1);
    expect(rest!.coverage).toEqual({ limit: 500, truncated: false, nextOffset: null });
  });
});

/** A stored cell row with every stage done, for the reason mapping alone. */
function row(overrides: Partial<CellQualityRow> = {}): CellQualityRow {
  return {
    dataset: "synthetic-dataset",
    parser_name: "synthetic-parser",
    fetch_unit_key: null,
    period_kind: "latest",
    period: null,
    period_state: null,
    current_rule: "published-eligible",
    newest_run_id: 7,
    newest_captured_at: "2099-01-01T00:00:00.000Z",
    newest_run_succeeded: 1,
    latest_producer_run_id: 7,
    artifacts: 2,
    observations: 2,
    unresolved_identities: 0,
    identity_missing: 0,
    unit_outcome_unknown: 0,
    raw_stored: 2,
    not_queued: 0,
    not_eligible: 0,
    published: 2,
    pending: 0,
    failed: 0,
    unpublished: 0,
    failure_codes_json: "[null]",
    unit_failed: 0,
    unit_failure_code: null,
    incomplete_coverage: null,
    coverage_causes_json: null,
    unreported_coverage: 0,
    current_run_id: 7,
    current_captured_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("one reason per stored state", () => {
  const valid = (entry: ReturnType<typeof cell>) =>
    validCollectionQualityCells({
      apiVersion: 5,
      freshnessAsOf: freshnessAsOf(AS_OF),
      sourceId: "vpass",
      latestFetchRun: null,
      cells: [{ ...entry, freshness: cellFreshness(entry, freshnessAsOf(AS_OF).date, null) }],
      coverage: { limit: 500, truncated: false, nextOffset: null },
    });

  test("stored stages never assert provider retention completeness", () => {
    const entry = cell(row());
    expect(entry).toMatchObject({ state: "current", reasons: ["retention_not_assessed"] });
    expect(valid(entry)).toBe(true);
  });

  test.each([
    [{ newest_run_succeeded: 0 }, ["run_not_successful"]],
    [
      { unit_failed: 1, unit_failure_code: "human_required_reauth" },
      ["unit_failed", "user_action_required"],
    ],
    [
      { unit_failed: 1, unit_failure_code: "manual_agreement_required" },
      ["unit_failed", "user_action_required"],
    ],
    [{ unit_failed: 1, unit_failure_code: "fetch_failed" }, ["unit_failed"]],
    [{ raw_stored: 1 }, ["raw_not_reachable"]],
    [{ published: 1, pending: 1 }, ["parse_pending"]],
    [{ published: 1, failed: 1, failure_codes_json: '["parser_rejected"]' }, ["parser_rejected"]],
    [
      { published: 0, failed: 2, failure_codes_json: '["parser_rejected","persistence_failed"]' },
      ["parse_failed", "parser_rejected"],
    ],
    [{ published: 1, failed: 1, failure_codes_json: "[null]" }, ["parse_failed"]],
    [{ published: 1, unpublished: 1 }, ["parse_unpublished"]],
    [{ incomplete_coverage: 1, coverage_causes_json: '["page_missing"]' }, ["coverage_incomplete"]],
    [
      { current_run_id: 3, current_captured_at: "2098-12-31T00:00:00.000Z" },
      ["newer_capture_not_current"],
    ],
    [{ current_run_id: null, current_captured_at: null }, ["no_current_capture"]],
    [
      {
        period_kind: "statement-slot",
        period: null,
        period_state: "unconfirmed",
        current_run_id: null,
        current_captured_at: null,
      },
      ["no_current_capture", "period_unplaced"],
    ],
    [{ unreported_coverage: 1 }, ["coverage_not_recorded"]],
    [{ latest_producer_run_id: 9 }, ["not_in_latest_run"]],
    [
      {
        parser_name: null,
        published: 0,
        not_queued: 1,
        not_eligible: 1,
        current_run_id: null,
        current_captured_at: null,
      },
      ["parse_not_queued", "not_parse_eligible", "no_current_capture"],
    ],
  ] as const)("%o gives %o", (overrides, reasons) => {
    const entry = cell(row(overrides as Partial<CellQualityRow>));
    expect(entry.reasons.filter((reason) => reason !== "retention_not_assessed")).toEqual([
      ...reasons,
    ]);
    expect(valid(entry)).toBe(true);
  });

  test("a stored code that is not a safe code is never passed on", () => {
    const entry = cell(
      row({
        published: 1,
        failed: 1,
        failure_codes_json: '["Provider said: no"]',
        unit_failed: 1,
        unit_failure_code: "Line\nbreak",
      }),
    );
    expect(entry.newest.failureCodes).toEqual(["unclassified"]);
    expect(entry.newest.unitFailureCode).toBe("unclassified");
    expect(valid(entry)).toBe(true);
  });

  test("a collector's hyphenated unit code keeps its meaning", () => {
    const entry = cell(
      row({
        unit_failed: 1,
        unit_failure_code: "read-http-error",
      }),
    );
    expect(entry.newest.unitFailureCode).toBe("read_http_error");
    expect(entry.reasons).toContain("unit_failed");
    expect(entry.reasons).not.toContain("user_action_required");
    expect(valid(entry)).toBe(true);
  });

  test("the contract refuses a state the captures do not give, and an unnamed field", () => {
    const entry = cell(row());
    expect(valid({ ...entry, state: "older-current" })).toBe(false);
    expect(
      valid({
        ...entry,
        newest: { ...entry.newest, parses: { ...entry.newest.parses, published: 1 } },
      }),
    ).toBe(false);
    expect(valid({ ...entry, total: 0 } as never)).toBe(false);
    expect(valid({ ...entry, reasons: ["no_current_capture", "no_current_capture"] })).toBe(false);
  });
});

describe("an occurrence's run ids and the wire contract", () => {
  // A collector answer names at most MAX_RUN_IDS runs (a Vpass session with
  // more cards answers `run_ids_over_limit` with the first 100, ADR 0048
  // amendment 2026-11-08), and the alarm stores the answer as given. An
  // occurrence naming one run more puts the whole summary outside its
  // contract, which the web client refuses.
  test.each([
    [MAX_RUN_IDS, true],
    [MAX_RUN_IDS + 1, false],
  ])("an occurrence naming %i runs: summary valid %p", async (count, valid) => {
    const store = new QualityStore();
    store.occurrence("vpass", {
      nominalAt: "2099-01-02T21:00:00.000Z",
      status: "completed",
      runIds: Array.from({ length: count }, (_, i) => `synthetic-card-${i + 1}`),
    });
    const summary = await queryCollectionQualitySummary(executor(store), {
      asOf: "2099-01-03T00:00:00.000Z",
    });
    expect(validApiResponse("/api/collection-quality", summary)).toBe(valid);
  });
});

describe("freshness (collection-freshness-v1)", () => {
  const month = (value: string) => ({
    key: `activity-${value}.html`,
    dataset: "globalpass-activity",
  });
  function store(): QualityStore {
    const s = new QualityStore();
    const first = s.run({
      source: "global-pass",
      at: "2099-02-01T00:00:00Z",
      artifacts: [month("2099-01"), month("2098-12")],
    });
    for (const artifact of first.artifacts)
      s.parse(artifact, "global-pass-activity", { kind: "published" });
    const second = s.run({
      source: "global-pass",
      at: "2099-02-02T00:00:00Z",
      artifacts: [month("2099-01"), month("2098-12"), month("2098-11")],
    });
    s.parse(second.artifacts[0]!, "global-pass-activity", { kind: "published" });
    s.parse(second.artifacts[1]!, "global-pass-activity", { kind: "pending" });
    s.parse(second.artifacts[2]!, "global-pass-activity", {
      kind: "failed",
      code: "parser_rejected",
    });
    return s;
  }
  const freshness = async (s: QualityStore, asOf: string) => {
    const page = await queryCollectionQualityCells(executor(s), {
      sourceId: "global-pass",
      offset: 0,
      asOf,
    });
    expect(validApiResponse("/api/collection-quality/global-pass", page)).toBe(true);
    return {
      asOf: page!.freshnessAsOf,
      cells: page!.cells.map((entry) => [entry.period.value, entry.freshness]),
    };
  };

  test("a cell's age is its current capture's, in Asia/Tokyo civil days, to the answer's one instant", async () => {
    const s = store();
    // 2099-02-02T00:00Z is 09:00 on 2099-02-02 in Tokyo; 2099-02-02T15:00Z is 00:00 on 02-03.
    expect(await freshness(s, "2099-02-02T14:59:59.999Z")).toEqual({
      asOf: {
        policy: "collection-freshness-v1",
        at: "2099-02-02T14:59:59.999Z",
        date: "2099-02-02",
      },
      cells: [
        ["2099-01", { state: "same-day", ageDays: 0 }],
        ["2098-12", { state: "recent", ageDays: 1 }],
        ["2098-11", { state: "no-capture", ageDays: null }],
      ],
    });
    expect((await freshness(s, "2099-02-02T15:00:00.000Z")).cells).toEqual([
      ["2099-01", { state: "recent", ageDays: 1 }],
      ["2098-12", { state: "recent", ageDays: 2 }],
      ["2098-11", { state: "no-capture", ageDays: null }],
    ]);
    expect((await freshness(s, "2099-02-05T00:00:00.000Z")).cells).toEqual([
      ["2099-01", { state: "recent", ageDays: 3 }],
      ["2098-12", { state: "stale", ageDays: 4 }],
      ["2098-11", { state: "no-capture", ageDays: null }],
    ]);
    // A collector clock ahead of the reader's is age 0, never negative.
    expect((await freshness(s, "2099-01-31T00:00:00.000Z")).cells[0]).toEqual([
      "2099-01",
      { state: "same-day", ageDays: 0 },
    ]);
  });

  test("what the source waits on explains a stale or missing capture, never a fresh one", async () => {
    const s = store();
    s.occurrence("prestia-globalpass", {
      nominalAt: "2099-02-03T18:17:00.000Z",
      status: "failed",
      failureCode: "human_required_reauth",
    });
    expect((await freshness(s, "2099-02-05T00:00:00.000Z")).cells).toEqual([
      ["2099-01", { state: "recent", ageDays: 3 }],
      ["2098-12", { state: "human-required", ageDays: 4 }],
      ["2098-11", { state: "human-required", ageDays: null }],
    ]);
    // A stopped job is `disabled`; a person's wait comes first.
    s.db.run("UPDATE collection_schedules SET enabled = 0 WHERE id = 'prestia-globalpass'");
    expect((await freshness(s, "2099-02-05T00:00:00.000Z")).cells[1]![1]).toEqual({
      state: "human-required",
      ageDays: 4,
    });
    s.occurrence("prestia-globalpass", {
      nominalAt: "2099-02-04T18:17:00.000Z",
      status: "completed",
    });
    expect((await freshness(s, "2099-02-05T00:00:00.000Z")).cells).toEqual([
      ["2099-01", { state: "recent", ageDays: 3 }],
      ["2098-12", { state: "disabled", ageDays: 4 }],
      ["2098-11", { state: "disabled", ageDays: null }],
    ]);
  });

  test("a source's age is its newest fetch run's, whatever its outcome, with what it waits on", async () => {
    const s = store();
    s.run({ source: "vpass", at: "2099-02-04T00:00:00Z", outcome: "partial", artifacts: [] });
    s.occurrence("sbi-vc-keepalive", {
      nominalAt: "2099-02-04T21:15:00.000Z",
      status: "failed",
      failureCode: "manual_agreement_required",
    });
    const summary = await queryCollectionQualitySummary(executor(s), {
      asOf: "2099-02-06T00:00:00.000Z",
    });
    expect(validApiResponse("/api/collection-quality", summary)).toBe(true);
    expect(summary.freshnessAsOf).toEqual({
      policy: "collection-freshness-v1",
      at: "2099-02-06T00:00:00.000Z",
      date: "2099-02-06",
    });
    const of = (id: string) => summary.sources.find((source) => source.sourceId === id)!.freshness;
    expect(of("global-pass")).toEqual({ state: "stale", ageDays: 4 });
    expect(of("vpass")).toEqual({ state: "recent", ageDays: 2 });
    // Collection by hand only (SMBC Direct), a stopped job (PRESTIA bank), a
    // pending terms agreement (SBI VC), none ever captured, no collector.
    expect(of("smbc-bank")).toEqual({ state: "human-required", ageDays: null });
    expect(of("prestia")).toEqual({ state: "disabled", ageDays: null });
    expect(of("sbi-vc-trade")).toEqual({ state: "human-required", ageDays: null });
    expect(of("sony-bank")).toEqual({ state: "no-capture", ageDays: null });
    expect(of("paypay")).toEqual({ state: "no-capture", ageDays: null });
    // The V Point Pay app job is unsupported (never enabled); its e-mail path
    // has no job, so nothing says collection was switched off.
    expect(of("v-point-pay")).toEqual({ state: "no-capture", ageDays: null });
  });

  test("the contract checks each age against the policy and the capture it is of", async () => {
    const s = store();
    const page = (await queryCollectionQualityCells(executor(s), {
      sourceId: "global-pass",
      offset: 0,
      asOf: "2099-02-05T00:00:00.000Z",
    }))!;
    expect(validCollectionQualityCells(page)).toBe(true);
    const [fresh, older, missing] = page.cells as [
      (typeof page.cells)[number],
      (typeof page.cells)[number],
      (typeof page.cells)[number],
    ];
    const withCell = (index: number, value: (typeof page.cells)[number]) => ({
      ...page,
      cells: page.cells.map((entry, at) => (at === index ? value : entry)),
    });
    for (const [index, value] of [
      [0, { ...fresh, freshness: { state: "stale", ageDays: 3 } }],
      [0, { ...fresh, freshness: { state: "same-day", ageDays: 3 } }],
      [0, { ...fresh, freshness: { state: "recent", ageDays: null } }],
      [1, { ...older, freshness: { state: "no-capture", ageDays: 4 } }],
      [1, { ...older, freshness: { state: "human-required", ageDays: 2 } }],
      [2, { ...missing, freshness: { state: "stale", ageDays: null } }],
      [2, { ...missing, freshness: { state: "disabled", ageDays: 9 } }],
      // Consistent with the policy, but not the capture's age (3 days).
      [0, { ...fresh, freshness: { state: "recent", ageDays: 1 } }],
    ] as const)
      expect(validCollectionQualityCells(withCell(index, value as never))).toBe(false);
    expect(
      validCollectionQualityCells({
        ...page,
        freshnessAsOf: { ...page.freshnessAsOf, date: "2099-02-04" },
      }),
    ).toBe(false);
  });
});

test("a proven pre-RPC stop has a distinct reason in the shared UI and MCP wire contract", async () => {
  const store = new QualityStore();
  try {
    store.db
      .run(`INSERT INTO collection_schedule_occurrences(id,schedule_id,nominal_at,started_at,status,failure_code,dispatch_protocol,attempt_ref)
      VALUES('synthetic-not-dispatched','vpass','2099-01-03T21:00:00.000Z','2099-01-03T21:00:01.000Z','not_dispatched','not_dispatched',1,'synthetic-attempt')`);
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    expect(validApiResponse("/api/collection-quality", summary)).toBe(true);
    const source = summary.sources.find((row) => row.sourceId === "vpass")!;
    expect(source.reasons).toContain("occurrence_not_dispatched");
    expect(source.reasons).not.toContain("occurrence_uncertain");
    expect(source.schedules[0]?.latest).toMatchObject({
      status: "not_dispatched",
      failureCode: "not_dispatched",
      terminals: [],
    });
  } finally {
    store.db.close();
  }
});

test("failed terminal codes reach latest attempts and distinct unregistered buckets", async () => {
  const store = new QualityStore();
  try {
    const codes = [
      "login-unrecognized-page",
      "authentication-required",
      "9valid",
      "x".repeat(65),
      undefined,
    ];
    store.occurrence("vpass", {
      nominalAt: "2099-01-02T21:00:00.000Z",
      status: "failed",
      runIds: codes.map((_, index) => `failure-${index}`),
    });
    for (const [index, code] of codes.entries())
      store.terminal({
        source: "vpass",
        runId: `failure-${index}`,
        outcome: "failed",
        blockedCode: "provider_run_failed",
        ...(code === undefined ? {} : { providerFailureCode: code }),
      });
    const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
    expect(validApiResponse("/api/collection-quality", summary)).toBe(true);
    const source = summary.sources.find((row) => row.sourceId === "vpass")!;
    expect(source.schedules[0]!.latest!.terminals.map((row) => row.failureCode)).toEqual([
      "login_unrecognized_page",
      "authentication_required",
      "unclassified",
      "unclassified",
      null,
    ]);
    expect(source.unregistered.map((row) => row.failureCode).sort()).toEqual(
      [
        "login_unrecognized_page",
        "authentication_required",
        "unclassified",
        "unclassified",
        null,
      ].sort(),
    );
    expect(
      source.unregistered.every(
        (row) => row.runs === 1 && row.blockedCode === "provider_run_failed",
      ),
    ).toBe(true);
  } finally {
    store.db.close();
  }
});
