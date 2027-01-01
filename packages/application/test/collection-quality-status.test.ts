// The collection quality status view (src/query/collection-quality-status.ts,
// ADR 0045 amendment 2026-11-19): one line per configured job, its closed
// state, the owner's recovered rule (#1414), the bounded failure count, the
// datasets that do not publish, the wire contract and the answer's size, over
// the synthetic CORE store of packages/read-model. Every job is a configured
// job; every run id, unit, key and time is invented, and no amount or provider
// text is written.
import type { SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { validApiResponse } from "../../observation-shared/src/api-validation.ts";
import {
  COLLECTION_QUALITY_SUMMARY_BYTES,
  COLLECTION_STATUS_URGENCY,
  pageReadAnswerBytes,
  validCollectionStatus,
  validCollectionStatusSummary,
  type CollectionStatus,
  type CollectionStatusRow,
  type CollectionStatusSummary,
} from "../../observation-shared/src/collection-quality-contract.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import {
  ACCOUNT_COVERAGE_CELL_BOUND,
  STATUS_WAITING_CELLS_SQL,
  STATUS_CURRENT_CAPTURES_SQL,
  STATUS_OCCURRENCE_WINDOW,
  USAGE_CHECKS_SQL,
  type ProviderLinkRow,
  type ScheduleQualityRow,
} from "../../read-model/src/collection-quality.ts";
import { fullCoreSchema } from "../../read-model/test/card-usage-scale-fixture.ts";
import { confirmedLink, QualityStore } from "../../read-model/test/collection-quality-fixture.ts";
import { recordUsageCheckAnswers } from "../../storage-d1/src/core/usage-checks.ts";
import { sqliteD1 } from "../../storage-d1/test/sqlite.ts";
import { USAGE_CHECKS, usageChecks, type UsageCheck } from "../src/collection/usage-checks.ts";
import {
  directJobOf,
  jobCoreSources,
  queryCollectionQualityStatus,
  recoveryOf,
} from "../src/query/collection-quality-status.ts";
import { collectionStatusSummary } from "../src/query/collection-quality-detail.ts";
import {
  CollectionQualityLimitError,
  queryCollectionQualitySummary,
} from "../src/query/collection-quality.ts";

const AS_OF = "2099-01-20T00:00:00.000Z";
const DAY = 86_400_000;
const at = (day: number, time = "21:00:00.000") =>
  `2099-01-${String(day).padStart(2, "0")}T${time}Z`;

beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

function executor(store: QualityStore): SqlExecutor {
  return {
    all: async <T>(sql: string, args: readonly unknown[]) =>
      store.db.query(sql).all(...(args as SQLQueryBindings[])) as T[],
    first: async <T>(sql: string, args: readonly unknown[]) =>
      (store.db.query(sql).get(...(args as SQLQueryBindings[])) as T | null) ?? null,
  };
}

/** The real sources' usage checks are left out: each is overdue in a store no run answered. */
async function status(
  store: QualityStore,
  checksOf: (source: string) => readonly UsageCheck[] = () => [],
): Promise<CollectionStatus> {
  const answer = await queryCollectionQualityStatus(executor(store), { asOf: AS_OF, checksOf });
  // Every answer meets the wire contract, on the path the route serves it.
  expect(validCollectionStatus(answer)).toBe(true);
  expect(validApiResponse("/api/collection-quality", answer)).toBe(true);
  return answer;
}

async function row(store: QualityStore, job: string): Promise<CollectionStatusRow> {
  return (await status(store)).sources.find((entry) => entry.job === job)!;
}

/** A V Point run of `outcome`, storing one artifact whose parse is published unless `publish` is false. */
function vpointRun(store: QualityStore, time: string, publish = true, outcome = "success") {
  const run = store.run({
    source: "v-point",
    at: time,
    outcome: outcome as "success",
    artifacts: [{ key: "balance-info.json", dataset: "balance-info" }],
  });
  if (publish) store.parse(run.artifacts[0]!, "v-point-balance-info", { kind: "published" });
  return run;
}

describe("one line per configured job", () => {
  test("lists every configured job, by id, and a job with no receipt has no last run", async () => {
    const store = new QualityStore();
    const answer = await status(store);
    const jobs = store.all<{ id: string }>("SELECT id FROM collection_schedules ORDER BY id");
    expect(answer.sources.map((entry) => entry.job)).toEqual(jobs.map((job) => job.id));
    expect(answer).toMatchObject({ apiVersion: 1, view: "status", asOf: AS_OF });
    expect(await row(store, "myjcb")).toEqual({
      job: "myjcb",
      source: "myjcb",
      enabled: true,
      lastRun: null,
      lastSuccessAt: null,
      failuresSinceSuccess: 0,
      failureCode: null,
      state: "ok",
      notPublishing: [],
    });
    // A job that is not enabled is `disabled`, whatever its history.
    for (const job of ["prestia-bank", "smbc-direct", "vpoint-pay"])
      expect((await row(store, job)).state).toBe("disabled");
    expect((await row(store, "processor-tick")).source).toBeNull();
  });

  test("the CORE sources a job collects: its collectors', none for a keepalive or the tick", () => {
    expect(jobCoreSources({ kind: "collection", source: "vpoint" })).toEqual(["v-point"]);
    expect(jobCoreSources({ kind: "collection", source: "prestia-globalpass" })).toEqual([
      "global-pass",
    ]);
    expect(jobCoreSources({ kind: "keepalive", source: "sbi-vc-trade" })).toEqual([]);
    expect(jobCoreSources({ kind: "processor", source: null })).toEqual([]);
  });
});

describe("failures since the newest success", () => {
  test("a completed receipt is ok and is the last success", async () => {
    const store = new QualityStore();
    store.occurrence("myjcb", {
      nominalAt: at(10),
      startedAt: at(10, "21:00:01.000"),
      finishedAt: at(10, "21:03:00.000"),
      status: "completed",
    });
    expect(await row(store, "myjcb")).toMatchObject({
      lastRun: { at: at(10, "21:00:01.000"), status: "completed" },
      lastSuccessAt: at(10, "21:03:00.000"),
      failuresSinceSuccess: 0,
      failureCode: null,
      state: "ok",
    });
  });

  test("failed, uncertain and not dispatched receipts after it count; a running one does not", async () => {
    const store = new QualityStore();
    store.occurrence("myjcb", { nominalAt: at(10), status: "completed" });
    store.occurrence("myjcb", {
      nominalAt: at(11),
      status: "failed",
      failureCode: "collection_failed",
    });
    store.occurrence("myjcb", {
      nominalAt: at(12),
      status: "uncertain",
      failureCode: "dispatch_uncertain",
    });
    store.occurrence("myjcb", {
      nominalAt: at(13),
      status: "failed",
      failureCode: "collection_busy",
    });
    store.occurrence("myjcb", { nominalAt: at(14), status: "started" });
    const line = await row(store, "myjcb");
    expect(line).toMatchObject({
      lastRun: { at: at(14), status: "started" },
      lastSuccessAt: at(10),
      failuresSinceSuccess: 3,
      // The newest unrecovered failure's code.
      failureCode: "collection_busy",
      state: "failing",
    });
    expect(line.lastRun).not.toHaveProperty("failureCode");
  });

  test(`past ${STATUS_OCCURRENCE_WINDOW} receipts with no success the count is "100+"`, async () => {
    for (const [count, expected] of [
      [STATUS_OCCURRENCE_WINDOW, STATUS_OCCURRENCE_WINDOW],
      [STATUS_OCCURRENCE_WINDOW + 1, "100+"],
      [STATUS_OCCURRENCE_WINDOW + 40, "100+"],
    ] as const) {
      const store = new QualityStore();
      for (let index = 0; index < count; index += 1)
        store.occurrence("st-george", {
          nominalAt: new Date(Date.parse("2098-06-01T20:35:00.000Z") + index * DAY).toISOString(),
          status: "failed",
          failureCode: "collection_failed",
        });
      expect(await row(store, "st-george"), String(count)).toMatchObject({
        failuresSinceSuccess: expected,
        failureCode: "collection_failed",
        state: "failing",
        lastSuccessAt: null,
      });
    }
    // A success inside the window bounds the count, however many receipts the job holds.
    const store = new QualityStore();
    for (let index = 0; index < STATUS_OCCURRENCE_WINDOW + 10; index += 1)
      store.occurrence("st-george", {
        nominalAt: new Date(Date.parse("2098-06-01T20:35:00.000Z") + index * DAY).toISOString(),
        status: index === STATUS_OCCURRENCE_WINDOW + 6 ? "completed" : "failed",
        ...(index === STATUS_OCCURRENCE_WINDOW + 6 ? {} : { failureCode: "collection_failed" }),
      });
    expect((await row(store, "st-george")).failuresSinceSuccess).toBe(3);
  });

  test('a running newest receipt does not push an exact count to "100+"', async () => {
    // Oldest first: one completed receipt, `failed` failures, then one running.
    for (const [failed, expected] of [
      [STATUS_OCCURRENCE_WINDOW - 1, STATUS_OCCURRENCE_WINDOW - 1],
      [STATUS_OCCURRENCE_WINDOW, "100+"],
    ] as const) {
      const store = new QualityStore();
      for (let index = 0; index < failed + 2; index += 1) {
        const status = index === 0 ? "completed" : index === failed + 1 ? "started" : "failed";
        store.occurrence("st-george", {
          nominalAt: new Date(Date.parse("2098-06-01T20:35:00.000Z") + index * DAY).toISOString(),
          status,
          ...(status === "failed" ? { failureCode: "collection_failed" } : {}),
        });
      }
      expect(await row(store, "st-george"), String(failed)).toMatchObject({
        lastRun: { status: "started" },
        failuresSinceSuccess: expected,
        state: "failing",
        lastSuccessAt: expected === "100+" ? null : expect.any(String),
      });
    }
  });

  test("a success on the edge receipt ends an exact count of 100", async () => {
    // Oldest first: the edge receipt (completed, or a failure a run recovered),
    // then exactly STATUS_OCCURRENCE_WINDOW failures and no running receipt.
    for (const edge of ["completed", "recovered"] as const) {
      const store = new QualityStore();
      const nominal = (index: number) =>
        new Date(Date.parse("2098-06-01T20:35:00.000Z") + index * DAY).toISOString();
      for (let index = 0; index <= STATUS_OCCURRENCE_WINDOW; index += 1) {
        const failed = index > 0 || edge === "recovered";
        store.occurrence("st-george", {
          nominalAt: nominal(index),
          status: failed ? "failed" : "completed",
          ...(failed ? { failureCode: "collection_failed" } : {}),
        });
      }
      if (edge === "recovered")
        store.run({
          source: "st-george",
          at: new Date(Date.parse(nominal(0)) + 60_000).toISOString(),
          artifacts: [],
        });
      expect(await row(store, "st-george"), edge).toMatchObject({
        failuresSinceSuccess: STATUS_OCCURRENCE_WINDOW,
        failureCode: "collection_failed",
        state: "failing",
        lastSuccessAt: expect.any(String),
      });
    }
  });

  test("a failure code of the owner's kind is needs-owner", async () => {
    const store = new QualityStore();
    store.occurrence("myjcb", {
      nominalAt: at(11),
      status: "failed",
      failureCode: "human_required",
    });
    expect(await row(store, "myjcb")).toMatchObject({
      failuresSinceSuccess: 1,
      failureCode: "human_required",
      state: "needs-owner",
    });
    const sbi = new QualityStore();
    sbi.occurrence("sbi-vc-trade", {
      nominalAt: at(11),
      status: "failed",
      failureCode: "manual_agreement_required",
    });
    expect((await row(sbi, "sbi-vc-trade")).state).toBe("needs-owner");
  });
});

describe("the recovered rule (#1414)", () => {
  const failed = (store: QualityStore, day: number) =>
    store.occurrence("vpoint", {
      nominalAt: at(day, "21:15:00.000"),
      startedAt: at(day, "21:15:00.500"),
      finishedAt: at(day, "21:15:05.000"),
      status: "failed",
      failureCode: "reauthentication_pending",
    });

  test("a failure followed by a succeeded run before the next receipt is recovered and ok", async () => {
    const store = new QualityStore();
    failed(store, 18);
    vpointRun(store, at(18, "21:15:25.000"));
    const line = await row(store, "vpoint");
    expect(line).toEqual({
      job: "vpoint",
      source: "vpoint",
      enabled: true,
      lastRun: {
        at: at(18, "21:15:00.500"),
        status: "failed",
        failureCode: "reauthentication_pending",
        recovered: { at: at(18, "21:15:25.000"), by: "fetch_run" },
      },
      lastSuccessAt: at(18, "21:15:25.000"),
      failuresSinceSuccess: 0,
      failureCode: null,
      state: "ok",
      notPublishing: [],
    });
  });

  test("another account's run does not recover a job that shares its source", async () => {
    const store = new QualityStore();
    store.db.run("UPDATE collection_schedules SET enabled=1 WHERE source='mufg-card'");
    const receipt = (job: string, hour: string, result: "failed" | "completed") =>
      store.occurrence(job, {
        nominalAt: at(18, `${hour}:00:00.000`),
        startedAt: at(18, `${hour}:00:01.000`),
        finishedAt: at(18, `${hour}:01:00.000`),
        status: result,
        ...(result === "failed" ? { failureCode: "collection_failed" } : {}),
      });
    receipt("mufg-card-3", "21", "failed");
    receipt("mufg-card-2", "22", "completed");
    store.run({
      source: "mufg-card",
      at: at(18, "22:00:30.000"),
      outcome: "success",
      artifacts: [],
    });
    const failed = await row(store, "mufg-card-3");
    expect(failed).toMatchObject({
      state: "failing",
      failuresSinceSuccess: 1,
      failureCode: "collection_failed",
      lastSuccessAt: null,
    });
    expect(failed.lastRun).not.toHaveProperty("recovered");
    expect(await row(store, "mufg-card-2")).toMatchObject({
      state: "ok",
      lastSuccessAt: at(18, "22:01:00.000"),
    });
    expect(await row(store, "mufg-card")).toMatchObject({ lastRun: null, lastSuccessAt: null });
  });

  test("a daily failure that recovers every day stays ok", async () => {
    const store = new QualityStore();
    for (const day of [15, 16, 17, 18]) {
      failed(store, day);
      vpointRun(store, at(day, "21:15:25.000"));
    }
    expect(await row(store, "vpoint")).toMatchObject({ failuresSinceSuccess: 0, state: "ok" });
  });

  test("a failure with no success after it is not recovered: V Point's session waits on the owner", async () => {
    const store = new QualityStore();
    failed(store, 18);
    expect(await row(store, "vpoint")).toMatchObject({
      lastRun: { status: "failed", failureCode: "reauthentication_pending" },
      failuresSinceSuccess: 1,
      failureCode: "reauthentication_pending",
      state: "needs-owner",
    });
  });

  test("a succeeded run whose parse is still pending recovers it, as the summary reads it", async () => {
    // The follow-up run registers within seconds; its parse publishes on a
    // later Processor tick. Until then the source has collected: the status
    // view and the summary's V Point recovery agree that nobody must act.
    for (const stored of [true, false]) {
      const store = new QualityStore();
      failed(store, 18);
      if (stored) vpointRun(store, at(18, "21:15:25.000"), false);
      else store.run({ source: "v-point", at: at(18, "21:15:25.000"), artifacts: [] });
      expect(await row(store, "vpoint"), String(stored)).toMatchObject({
        lastRun: {
          failureCode: "reauthentication_pending",
          recovered: { at: at(18, "21:15:25.000"), by: "fetch_run" },
        },
        lastSuccessAt: at(18, "21:15:25.000"),
        failuresSinceSuccess: 0,
        state: "ok",
      });
      const summary = await queryCollectionQualitySummary(executor(store), { asOf: AS_OF });
      const source = summary.sources.find((entry) => entry.sourceId === "v-point")!;
      expect(source.reasons).not.toContain("user_action_required");
    }
  });

  test("a failed or partial run (a re-authentication request stores nothing and fails), or one at the failure's finish, does not recover it", async () => {
    for (const make of [
      (store: QualityStore) =>
        store.run({
          source: "v-point",
          at: at(18, "21:15:25.000"),
          outcome: "failed",
          artifacts: [],
        }),
      (store: QualityStore) => vpointRun(store, at(18, "21:15:25.000"), true, "partial"),
      (store: QualityStore) => vpointRun(store, at(18, "21:15:05.000")),
      (store: QualityStore) => vpointRun(store, at(18, "21:15:01.000")),
    ]) {
      const store = new QualityStore();
      failed(store, 18);
      make(store);
      const line = await row(store, "vpoint");
      expect(line.lastRun).not.toHaveProperty("recovered");
      expect(line.failuresSinceSuccess).toBe(1);
    }
  });

  test("a success after the next receipt started recovers that one, not the earlier failure", async () => {
    // Day 17 fails with no success before day 18 starts; day 18 recovers.
    const store = new QualityStore();
    failed(store, 17);
    failed(store, 18);
    vpointRun(store, at(18, "21:16:00.000"));
    expect(await row(store, "vpoint")).toMatchObject({
      lastRun: { recovered: { at: at(18, "21:16:00.000") } },
      failuresSinceSuccess: 0,
      state: "ok",
    });
    // Day 17 recovers before day 18 starts; day 18 does not: one failure since that success.
    const later = new QualityStore();
    failed(later, 17);
    vpointRun(later, at(17, "21:16:00.000"));
    failed(later, 18);
    expect(await row(later, "vpoint")).toMatchObject({
      failuresSinceSuccess: 1,
      lastSuccessAt: at(17, "21:16:00.000"),
    });
  });

  test("an uncertain receipt with no finish is anchored at its start; nominal time decides nothing", () => {
    const success = (time: string) => ({ at: time, time: Date.parse(time) });
    const receipt = { status: "uncertain", started_at: at(18, "21:15:00.500"), finished_at: null };
    expect(recoveryOf(receipt, null, [success(at(18, "21:15:00.600"))])).not.toBeNull();
    expect(recoveryOf(receipt, null, [success(at(18, "21:15:00.400"))])).toBeNull();
    // The earliest qualifying run is the one that recovered it.
    expect(
      recoveryOf(receipt, at(19, "21:15:00.000"), [
        success(at(19, "01:00:00.000")),
        success(at(18, "22:00:00.000")),
        success(at(19, "22:00:00.000")),
      ])?.at,
    ).toBe(at(18, "22:00:00.000"));
    expect(
      recoveryOf({ ...receipt, status: "completed" }, null, [success(at(19, "01:00:00.000"))]),
    ).toBeNull();
  });

  test("the last success is the newer of a completed receipt and a recovering run", async () => {
    const store = new QualityStore();
    store.occurrence("vpoint", {
      nominalAt: at(16, "21:15:00.000"),
      finishedAt: at(16, "21:20:00.000"),
      status: "completed",
    });
    failed(store, 18);
    vpointRun(store, at(18, "21:15:25.000"));
    expect((await row(store, "vpoint")).lastSuccessAt).toBe(at(18, "21:15:25.000"));
  });
});

describe("datasets that do not publish", () => {
  /** A Vpass card month captured `day`, from a successful or a partial run. */
  function vpassCapture(store: QualityStore, day: number, partial: boolean, unit = "card-a") {
    const run = store.run({
      source: "vpass",
      at: at(day),
      outcome: partial ? "partial" : "success",
      units: {
        [unit]: partial
          ? { outcome: "partial", code: "stated_total_mismatch" }
          : { outcome: "success" },
      },
      artifacts: [{ key: "months/209901/top-001.json", dataset: "statement-page", unit }],
    });
    if (!partial) store.parse(run.artifacts[0]!, "vpass-statement-page", { kind: "published" });
    return run;
  }

  test("a newest capture with no published parse, older than three Tokyo days since the last parsed one, is degraded", async () => {
    const store = new QualityStore();
    vpassCapture(store, 5, false);
    vpassCapture(store, 18, true);
    store.occurrence("vpass", { nominalAt: at(18), status: "completed" });
    const line = await row(store, "vpass");
    expect(line).toMatchObject({ failuresSinceSuccess: 0, state: "degraded" });
    expect(line.notPublishing).toHaveLength(1);
    const [entry] = line.notPublishing;
    expect(entry).toMatchObject({
      dataset: "statement-page",
      units: 1,
      newestParsedCapture: at(5),
      // 2099-01-06 (Tokyo) to 2099-01-20.
      ageDays: 14,
    });
    expect(entry!.reasons).toEqual(expect.arrayContaining(["run_not_successful", "unit_failed"]));
    expect(entry!.reasons).not.toContain("retention_not_assessed");
  });

  test("a dataset whose newest capture failed to parse is dated by its older published capture", async () => {
    const store = new QualityStore();
    // card-b is published and is not looked up: the dataset's newest parsed
    // time is its own.
    for (const [day, unit, published] of [
      [5, "card-a", true],
      [6, "card-b", true],
      [18, "card-a", false],
    ] as const) {
      const run = store.run({
        source: "vpass",
        at: at(day),
        units: { [unit]: { outcome: "success" } },
        artifacts: [
          {
            key: `months/20990${unit === "card-a" ? 1 : 2}/top-001.json`,
            dataset: "statement-page",
            unit,
          },
        ],
      });
      store.parse(
        run.artifacts[0]!,
        "vpass-statement-page",
        published ? { kind: "published" } : { kind: "failed", code: "parse_error" },
      );
    }
    // A second dataset with its own older publication, and one with none.
    for (const [day, key, published] of [
      [3, "one", true],
      [18, "one", false],
      [18, "two", false],
    ] as const) {
      const run = store.run({
        source: "vpass",
        at: at(day),
        artifacts: [{ key: `${key}.json`, dataset: `synthetic-${key}` }],
      });
      store.parse(
        run.artifacts[0]!,
        "synthetic-parser",
        published ? { kind: "published" } : { kind: "failed", code: "parse_error" },
      );
    }
    store.occurrence("vpass", { nominalAt: at(18), status: "completed" });
    const line = await row(store, "vpass");
    expect(
      Object.fromEntries(
        line.notPublishing.map((entry) => [entry.dataset, entry.newestParsedCapture]),
      ),
    ).toEqual({ "statement-page": at(6), "synthetic-one": at(3), "synthetic-two": null });
  });

  test("a unit no parser ever named is listed once another unit of its dataset was published", async () => {
    const store = new QualityStore();
    vpassCapture(store, 18, true, "card-a");
    store.occurrence("vpass", { nominalAt: at(18), status: "completed" });
    expect((await row(store, "vpass")).notPublishing).toEqual([]);
    vpassCapture(store, 6, false, "card-b");
    expect((await row(store, "vpass")).notPublishing).toMatchObject([
      { dataset: "statement-page", units: 1, newestParsedCapture: at(6) },
    ]);
  });

  test("current captures are looked up only for unpublished cells that were once published", async () => {
    const store = new QualityStore();
    const sql = executor(store);
    const asked: unknown[] = [];
    const db: SqlExecutor = {
      ...sql,
      all: async <T>(statement: string, params: readonly unknown[]) => {
        if (statement === STATUS_CURRENT_CAPTURES_SQL) asked.push(JSON.parse(String(params[0])));
        return sql.all<T>(statement, params);
      },
    };
    vpassCapture(store, 5, false, "card-a");
    const failed = (day: number, unit: string) =>
      store.parse(vpassCapture(store, day, true, unit).artifacts[0]!, "vpass-statement-page", {
        kind: "failed",
        code: "parse_error",
      });
    failed(18, "card-b");
    await queryCollectionQualityStatus(db, { asOf: AS_OF });
    expect(asked).toEqual([]);
    failed(18, "card-a");
    await queryCollectionQualityStatus(db, { asOf: AS_OF });
    expect(asked).toEqual([[expect.arrayContaining(["vpass", "statement-page", "card-a"])]]);
  });

  test("a recent unpublished capture is listed but not degraded; a dataset never parsed is aged from its capture", async () => {
    const store = new QualityStore();
    vpassCapture(store, 17, false);
    vpassCapture(store, 19, true);
    store.occurrence("vpass", { nominalAt: at(19), status: "completed" });
    const recent = await row(store, "vpass");
    expect(recent.state).toBe("ok");
    expect(recent.notPublishing).toMatchObject([{ newestParsedCapture: at(17), ageDays: 2 }]);
    // Captures whose parses failed name the parser; none was ever published.
    const never = new QualityStore();
    for (const [day, unit] of [
      [2, "card-a"],
      [19, "card-b"],
    ] as const) {
      const run = never.run({
        source: "vpass",
        at: at(day),
        units: { [unit]: { outcome: "success" } },
        artifacts: [{ key: "months/209901/top-001.json", dataset: "statement-page", unit }],
      });
      never.parse(run.artifacts[0]!, "vpass-statement-page", {
        kind: "failed",
        code: "parse_error",
      });
    }
    never.occurrence("vpass", { nominalAt: at(19), status: "completed" });
    expect(await row(never, "vpass")).toMatchObject({
      state: "degraded",
      notPublishing: [
        { dataset: "statement-page", units: 2, newestParsedCapture: null, ageDays: 17 },
      ],
    });
  });

  test("a unit that waits on the owner makes the job needs-owner while its receipts complete", async () => {
    const store = new QualityStore();
    vpassCapture(store, 17, false);
    const run = store.run({
      source: "vpass",
      at: at(18),
      outcome: "partial",
      units: { "card-a": { outcome: "human_required", code: "human_required_reauth" } },
      artifacts: [{ key: "months/209901/top-001.json", dataset: "statement-page", unit: "card-a" }],
    });
    expect(run.artifacts).toHaveLength(1);
    store.occurrence("vpass", { nominalAt: at(18), status: "completed" });
    const line = await row(store, "vpass");
    expect(line.state).toBe("needs-owner");
    expect(line.notPublishing[0]!.reasons).toContain("user_action_required");
  });

  test("the status read refuses one source's extra cell before rendering any partial source", async () => {
    const store = new QualityStore();
    const sql = executor(store);
    let reads = 0;
    let extra = 0;
    const cell = store.run({
      source: "vpass",
      at: at(17),
      artifacts: [{ key: "months/209901/top-001.json", dataset: "statement-page" }],
    });
    store.parse(cell.artifacts[0]!, "vpass-statement-page", {
      kind: "failed",
      code: "parse_error",
    });
    const db: SqlExecutor = {
      ...sql,
      all: async <T>(statement: string, params: readonly unknown[]) => {
        if (statement !== STATUS_WAITING_CELLS_SQL) return sql.all<T>(statement, params);
        reads++;
        // All sources in one statement, with room for every one at its bound.
        const sources = JSON.parse(String(params[0])) as string[];
        expect(new Set(sources).size).toBe(sources.length);
        expect(sources).toContain("vpass");
        expect(params[1]).toBe(ACCOUNT_COVERAGE_CELL_BOUND * sources.length + 1);
        const [only, ...others] = await sql.all<T>(statement, params);
        expect(others).toEqual([]);
        // No two cells of one parser share an artifact.
        return Array.from({ length: ACCOUNT_COVERAGE_CELL_BOUND + extra }, (_, index) => ({
          ...only!,
          artifact_ids_json: JSON.stringify([1_000_000 + index]),
        }));
      },
    };
    try {
      expect((await queryCollectionQualityStatus(db, { asOf: AS_OF })).sources).not.toEqual([]);
      expect(reads).toBe(1);
      reads = 0;
      extra = 1;
      await expect(queryCollectionQualityStatus(db, { asOf: AS_OF })).rejects.toBeInstanceOf(
        CollectionQualityLimitError,
      );
      expect(reads).toBe(1);
    } finally {
      store.db.close();
    }
  });

  /** `sql`, with `write` run once right after the first statement's answer. */
  const writingBetween = (sql: SqlExecutor, write: () => void): SqlExecutor => {
    let pending = true;
    return {
      ...sql,
      all: async <T>(statement: string, params: readonly unknown[]) => {
        const rows = await sql.all<T>(statement, params);
        if (statement === STATUS_WAITING_CELLS_SQL && pending) {
          pending = false;
          write();
        }
        return rows;
      },
    };
  };

  test("a cell published between the statements is not listed", async () => {
    const store = new QualityStore();
    const run = store.run({
      source: "vpass",
      at: at(17),
      artifacts: ["001", "002"].map((page) => ({
        key: `months/209901/top-${page}.json`,
        dataset: "statement-page",
      })),
    });
    const sql = executor(store);
    const listed = async (db: SqlExecutor) =>
      (await queryCollectionQualityStatus(db, { asOf: AS_OF })).sources.find(
        (row) => row.source === "vpass",
      )!.notPublishing;
    try {
      for (const artifact of run.artifacts)
        store.parse(artifact, "vpass-statement-page", { kind: "failed", code: "parse_error" });
      expect((await listed(sql)).map((entry) => entry.dataset)).toEqual(["statement-page"]);
      const between = writingBetween(sql, () => {
        store.parse(run.artifacts[0]!, "vpass-statement-page", {
          kind: "published",
          version: "9.0.0",
        });
      });
      expect(await listed(between)).toEqual([]);
      // The next request agrees.
      expect(await listed(sql)).toEqual([]);
    } finally {
      store.db.close();
    }
  });

  test("a capture published between the statements counts for its dataset's other cells", async () => {
    const store = new QualityStore();
    const run = store.run({
      source: "vpass",
      at: at(10),
      units: { a: { outcome: "success" }, b: { outcome: "success" } },
      artifacts: ["a", "b"].map((unit) => ({ key: `${unit}.json`, dataset: "card-list", unit })),
    });
    const sql = executor(store);
    const vpass = async (db: SqlExecutor) => {
      const answer = await queryCollectionQualityStatus(db, { asOf: AS_OF });
      return answer.sources.find((row) => row.source === "vpass")!;
    };
    try {
      store.parse(run.artifacts[0]!, "vpass-card-list", { kind: "failed", code: "parse_error" });
      const between = await vpass(
        writingBetween(sql, () => {
          store.parse(run.artifacts[0]!, "vpass-card-list", {
            kind: "published",
            version: "9.0.0",
          });
        }),
      );
      expect(between.notPublishing).toMatchObject([
        { dataset: "card-list", units: 1, newestParsedCapture: at(10) },
      ]);
      // The next request agrees.
      expect(between).toEqual(await vpass(sql));
    } finally {
      store.db.close();
    }
  });

  test("facts belong to their own cells when a run is excluded between the statements", async () => {
    const store = new QualityStore();
    const failed = (source: string, dataset: string, day: number, code: string) => {
      const run = store.run({
        source,
        at: at(day),
        artifacts: [{ key: `${dataset}.json`, dataset }],
      });
      store.parse(run.artifacts[0]!, `${source}-${dataset}`, { kind: "failed", code });
      return run.run;
    };
    const sql = executor(store);
    try {
      const runs = new Map([
        ["aaa", failed("vpass", "aaa", 15, "parser_rejected")],
        ["bbb", failed("vpass", "bbb", 16, "parse_error")],
      ]);
      failed("sony-bank", "ccc", 17, "parser_rejected");
      const listed = async (db: SqlExecutor) =>
        new Map(
          (await queryCollectionQualityStatus(db, { asOf: AS_OF })).sources.flatMap((row) =>
            row.notPublishing.map((entry) => [entry.dataset, entry.reasons] as const),
          ),
        );
      const before = await listed(sql);
      expect([...before.keys()].sort()).toEqual(["aaa", "bbb", "ccc"]);
      // Each source's own newest run has its cell.
      expect(before.get("aaa")).toContain("not_in_latest_run");
      expect(before.get("bbb")).not.toContain("not_in_latest_run");
      expect(before.get("ccc")).not.toContain("not_in_latest_run");
      // Whichever of the two comes first, the other one keeps its own reasons.
      for (const [gone, kept] of [
        ["aaa", "bbb"],
        ["bbb", "aaa"],
      ] as const) {
        store.db.exec("SAVEPOINT excluded");
        const between = await listed(
          writingBetween(sql, () => {
            store.db
              .prepare(
                "INSERT INTO fetch_run_annotations VALUES(?,'exclude_from_financial_views','synthetic',0)",
              )
              .run(runs.get(gone)!);
          }),
        );
        store.db.exec("ROLLBACK TO excluded; RELEASE excluded");
        expect([...between.keys()].sort()).toEqual([kept, "ccc"]);
        const parse = (reasons: readonly string[]) =>
          reasons.filter((reason) => reason.startsWith("parse"));
        expect(parse(between.get(kept)!)).toEqual(parse(before.get(kept)!));
      }
    } finally {
      store.db.close();
    }
  });

  test("a disabled job reads no cells", async () => {
    const store = new QualityStore();
    store.run({
      source: "prestia",
      at: at(2),
      outcome: "partial",
      artifacts: [{ key: "synthetic.json", dataset: "synthetic-dataset" }],
    });
    expect(await row(store, "prestia-bank")).toMatchObject({
      state: "disabled",
      notPublishing: [],
    });
  });
});

describe("the aggregator's own link states (ADR 0132)", () => {
  const V2 = (n: number) => `moneyforward-account-v2-${String(n).repeat(64)}`;
  /** One MoneyForward run: its index read with `links` (ordinal → row), and detail pages for `details`. */
  function mfRun(
    store: QualityStore,
    day: number,
    links: [number, string, string | null, string | null, string | null][],
    details: Record<number, string> = {},
  ) {
    const run = store.run({
      source: "moneyforward-me",
      at: at(day),
      units: Object.fromEntries(
        Object.values(details).map((key) => [key, { outcome: "success" as const }]),
      ),
      artifacts: [
        { key: "accounts.html", dataset: "accounts-index" },
        ...Object.entries(details).map(([ordinal, key]) => ({
          key: `account-detail-${ordinal.padStart(2, "0")}.html`,
          dataset: "account-detail",
          unit: key,
        })),
      ],
    });
    const parse = store.parse(run.artifacts[0]!, "moneyforward-link-status", {
      kind: "published",
    })!;
    for (const [ordinal, state, reason, lastFetched, failed] of links)
      store.db.run(
        `INSERT INTO aggregator_link_status_observations(parse_run_id,ordinal,link_state,reason,
           provider_last_fetched_at,provider_failed_at,observed_at,raw_locator) VALUES(?,?,?,?,?,?,?,?)`,
        [
          parse,
          ordinal,
          state,
          reason,
          lastFetched,
          failed,
          at(day),
          `html:accounts-index:row-${ordinal}`,
        ],
      );
    return run;
  }

  test("lists the links that are not ok on the MoneyForward line, by the same run's units, without changing its state", async () => {
    const store = new QualityStore();
    mfRun(
      store,
      19,
      [
        [1, "ok", null, at(19, "06:00:00.000"), null],
        [2, "error", "setting_error_access_expired", at(2, "17:45:00.000"), at(10, "17:31:00.000")],
        [3, "unrecognized", null, null, null],
      ],
      { 1: V2(1), 2: V2(2) },
    );
    store.occurrence("moneyforward-me", { nominalAt: at(19), status: "completed" });
    const answer = await status(store);
    const line = answer.sources.find((entry) => entry.job === "moneyforward-me")!;
    expect(line.state).toBe("ok");
    expect(line.providerLinksCapturedAt).toBe(at(19));
    expect(line.providerLinkUpdates).toEqual([
      { unit: V2(1), source: null, lastFetchedAt: at(19, "06:00:00.000"), lastFetchedAgeDays: 1 },
    ]);
    expect(line.providerLinkErrors).toEqual([
      {
        unit: V2(2),
        state: "error",
        reason: "setting_error_access_expired",
        failedAt: at(10, "17:31:00.000"),
        lastFetchedAt: at(2, "17:45:00.000"),
        lastFetchedAgeDays: 17,
      },
      // No detail page names ordinal 3 in that run: unattributed.
      {
        unit: null,
        state: "unrecognized",
        reason: null,
        failedAt: null,
        lastFetchedAt: null,
        lastFetchedAgeDays: null,
      },
    ]);
    // Only the aggregator's line carries the list.
    expect(
      answer.sources.filter((entry) => entry.providerLinkErrors !== undefined).map((e) => e.job),
    ).toEqual(["moneyforward-me"]);
  });

  test("only the newest read index counts, and a unit is never taken from another run", async () => {
    const store = new QualityStore();
    mfRun(store, 17, [[1, "error", "setting_error_other", at(16), null]], { 1: V2(1) });
    // The newer run kept positional units: its error is unattributed.
    mfRun(store, 18, [[1, "error", "error_other", at(17), at(18, "01:00:00.000")]], {
      1: "account-01",
    });
    const line = await row(store, "moneyforward-me");
    expect(line.providerLinkErrors).toMatchObject([{ unit: null, reason: "error_other" }]);
    // Once every link is ok again, the list is empty and says which capture.
    mfRun(store, 19, [[1, "ok", null, at(19, "06:00:00.000"), null]], { 1: V2(1) });
    expect(await row(store, "moneyforward-me")).toMatchObject({
      providerLinksCapturedAt: at(19),
      providerLinkErrors: [],
    });
  });

  test("an index with no published read lists nothing", async () => {
    const store = new QualityStore();
    const run = store.run({
      source: "moneyforward-me",
      at: at(19),
      artifacts: [{ key: "accounts.html", dataset: "accounts-index" }],
    });
    store.parse(run.artifacts[0]!, "moneyforward-link-status", { kind: "pending" });
    expect(await row(store, "moneyforward-me")).toMatchObject({
      providerLinksCapturedAt: null,
      providerLinkErrors: [],
      providerLinkUpdates: [],
    });
  });

  test("only a unanimous eligible connection review names an institution, across import routes", async () => {
    const store = new QualityStore();
    const old = mfRun(store, 17, [[1, "ok", null, null, null]], { 1: V2(1) });
    const review = (producer: string, source: string) => {
      store.db.run(
        `INSERT OR IGNORE INTO producers(id,kind,display_name)
         SELECT ?,kind,'Synthetic route' FROM producers WHERE id='collector-r2-importer'`,
        [producer],
      );
      store.db.run(
        `INSERT INTO account_connection_reviews_v2(
          producer_id,connection_key,revision,label,status,related_source_id,reason,reason_code,
          verifier_version,detail_artifact_id,direct_reference_ids_json,created_at)
         VALUES(?,?,1,'Synthetic','unresolved',?,'Synthetic','no-direct-number',
           'mf-connection-proof-v2',?,'[]',?)`,
        [producer, V2(1), source, old.artifacts[1]!, at(17)],
      );
    };
    review("collector-moneyforward-me", "vpass");
    // A later capture reverses ordinals and has no date for its other link.
    mfRun(
      store,
      19,
      [
        [1, "ok", null, null, null],
        [2, "ok", null, at(17), null],
      ],
      {
        1: V2(2),
        2: V2(1),
      },
    );
    const line = await row(store, "moneyforward-me");
    expect(line.providerLinkUpdates).toEqual([
      { unit: V2(2), source: null, lastFetchedAt: null, lastFetchedAgeDays: null },
      { unit: V2(1), source: "vpass", lastFetchedAt: at(17), lastFetchedAgeDays: 2 },
    ]);
    expect(line.providerLinkErrors).toEqual([]);
    review("collector-r2-importer", "smbc-bank");
    expect((await row(store, "moneyforward-me")).providerLinkUpdates?.[1]?.source).toBeNull();
  });

  test("compare MF clocks with the single direct job, including a stopped manual job", async () => {
    const store = new QualityStore();
    const first = mfRun(
      store,
      16,
      [
        [1, "ok", null, at(14), null],
        [2, "error", "setting_error_access_expired", at(11), at(12)],
      ],
      { 1: V2(1), 2: V2(2) },
    );
    confirmedLink(store, V2(1), first.artifacts[1]!, "smbc-bank", at(15));
    confirmedLink(store, V2(2), first.artifacts[2]!, "prestia", at(13));
    const answer = await status(store);
    const mf = answer.sources.find((row) => row.job === "moneyforward-me")!;
    expect(mf.providerLinksCapturedAt).toBe(at(16));
    expect(mf.providerLinkUpdates).toMatchObject([
      { source: "smbc-bank", directJob: "smbc-direct", lastFetchedAt: at(14) },
    ]);
    expect(mf.providerLinkErrors).toMatchObject([
      { source: "prestia", directJob: "prestia-bank", lastFetchedAt: at(11) },
    ]);
    expect(answer.sources.find((row) => row.job === "smbc-direct")).toMatchObject({
      state: "disabled",
      lastSuccessAt: at(15),
    });
    expect(answer.sources.find((row) => row.job === "prestia-bank")).toMatchObject({
      state: "disabled",
      lastSuccessAt: at(13),
    });
    expect(mf.state).toBe("ok");
    // A job is only named for a link whose institution is known.
    const unknown = structuredClone(answer);
    for (const entry of unknown.sources) {
      for (const update of entry.providerLinkUpdates ?? []) update.source = null;
    }
    expect(validCollectionStatus(unknown)).toBe(false);
    const unnamed = structuredClone(answer);
    for (const entry of unnamed.sources)
      for (const error of entry.providerLinkErrors ?? []) delete error.source;
    expect(validCollectionStatus(unnamed)).toBe(false);
    for (const directJob of ["unknown-job", "moneyforward-me", "processor-tick"]) {
      const broken = structuredClone(answer);
      broken.sources.find(
        (row) => row.job === "moneyforward-me",
      )!.providerLinkUpdates![0]!.directJob = directJob;
      expect(validCollectionStatus(broken)).toBe(false);
    }
    // A second chain recognizes the institution but has no direct proof.
    store.db.run(`INSERT INTO producers(id,kind,display_name)
      SELECT 'synthetic-second',kind,'Second' FROM producers WHERE id='collector-r2-importer'`);
    store.db.run(
      `INSERT INTO account_connection_reviews_v2(
        producer_id,connection_key,revision,label,status,related_source_id,reason,reason_code,
        verifier_version,detail_artifact_id,direct_reference_ids_json,created_at)
       VALUES('synthetic-second',?,1,'Synthetic','unresolved','smbc-bank','Synthetic','no-direct-number',
         'mf-connection-proof-v2',?,'[]',?)`,
      [V2(1), first.artifacts[1]!, at(18)],
    );
    const later = (await row(store, "moneyforward-me")).providerLinkUpdates![0]!;
    expect(later.source).toBe("smbc-bank");
    expect(later.directJob).toBeUndefined();
    store.db.close();
  });

  describe("which job collects a link's institution directly", () => {
    const link = (over: object = {}) =>
      ({
        ordinal: 1,
        unit_key: V2(1),
        related_source_id: "sbi-shinsei-bank",
        connection_confirmed: 1,
        ...over,
      }) as unknown as ProviderLinkRow;
    const job = (over: object = {}) =>
      ({
        id: "shinsei",
        source: "sbi-shinsei",
        kind: "collection",
        enabled: 1,
        supported: 1,
        ...over,
      }) as unknown as ScheduleQualityRow;
    const cases: [string, ProviderLinkRow, ProviderLinkRow[], ScheduleQualityRow[], boolean][] = [
      ["an enabled collection job", link(), [], [job()], true],
      ["a disabled collection job", link(), [], [job({ enabled: 0 })], true],
      [
        "a stopped manual job",
        link(),
        [],
        [job({ kind: "manual", enabled: 0, supported: 0 })],
        true,
      ],
      [
        "a job beside its keepalive",
        link(),
        [],
        [job(), job({ id: "k", kind: "keepalive" })],
        true,
      ],
      [
        "a job beside another source's",
        link(),
        [],
        [job(), job({ id: "v", source: "vpass" })],
        true,
      ],
      ["an unsupported collection job", link(), [], [job({ supported: 0 })], false],
      ["an enabled manual job", link(), [], [job({ kind: "manual" })], false],
      ["an email receiver", link(), [], [job({ kind: "email" })], false],
      ["only a keepalive", link(), [], [job({ kind: "keepalive" })], false],
      ["two jobs on the source", link(), [], [job(), job({ id: "second" })], false],
      ["a job and an email receiver", link(), [], [job(), job({ id: "e", kind: "email" })], false],
      ["no job on the source", link(), [], [job({ source: "vpass" })], false],
      ["an unconfirmed connection", link({ connection_confirmed: 0 }), [], [job()], false],
      ["no reviewed provider", link({ related_source_id: null }), [], [job()], false],
      ["a link without a unit", link({ unit_key: null }), [], [job()], false],
      ["a unit listed twice", link(), [link({ ordinal: 2 })], [job()], false],
      [
        "the aggregator's own job",
        link({ related_source_id: "moneyforward-me" }),
        [],
        [job({ source: "moneyforward-me" })],
        false,
      ],
    ];
    for (const [name, row, others, jobs, named] of cases)
      test(`${name}: ${named ? "named" : "not named"}`, () => {
        expect(directJobOf(row, [row, ...others], jobs)).toEqual(
          named ? { directJob: "shinsei" } : {},
        );
      });
  });

  test("a positional or malformed identity cannot borrow an institution from another capture", async () => {
    const store = new QualityStore();
    mfRun(store, 17, [[1, "ok", null, at(16), null]], { 1: V2(1) });
    mfRun(
      store,
      19,
      [
        [1, "ok", null, at(18), null],
        [2, "ok", null, null, null],
      ],
      {
        1: "account-01",
        2: "moneyforward-account-v2-unverified",
      },
    );
    const answer = await status(store);
    const line = answer.sources.find((entry) => entry.job === "moneyforward-me")!;
    expect(line.providerLinkUpdates).toEqual([
      { unit: null, source: null, lastFetchedAt: at(18), lastFetchedAgeDays: 1 },
      { unit: null, source: null, lastFetchedAt: null, lastFetchedAgeDays: null },
    ]);
    const [link] = line.providerLinkUpdates!;
    const valid = (patch: Partial<CollectionStatusRow>) =>
      validCollectionStatus({ ...answer, sources: [{ ...line, ...patch }] });
    expect(valid({ providerLinkUpdates: undefined })).toBe(true);
    expect(valid({ providerLinksCapturedAt: null })).toBe(false);
    expect(valid({ providerLinkUpdates: [{ ...link!, lastFetchedAgeDays: 0 }] })).toBe(false);
    expect(valid({ providerLinkUpdates: [{ ...link!, lastFetchedAgeDays: null }] })).toBe(false);
    expect(valid({ providerLinkUpdates: [{ ...link!, source: "vpass" }] })).toBe(false);
    const unknown = {
      unit: null,
      state: "unrecognized",
      reason: null,
      failedAt: null,
      lastFetchedAt: null,
      lastFetchedAgeDays: null,
    } as const;
    expect(valid({ providerLinkErrors: [unknown] })).toBe(true);
    expect(valid({ providerLinkErrors: [{ ...unknown, source: "vpass" }] })).toBe(false);
    expect(
      valid({ providerLinkErrors: [{ ...unknown, unit: "account-01", source: "vpass" }] }),
    ).toBe(false);
    expect(valid({ providerLinkErrors: [{ ...unknown, unit: V2(1), source: "vpass" }] })).toBe(
      true,
    );
    expect(
      valid({
        providerLinkUpdates: Array.from({ length: 64 }, () => link!),
        providerLinkErrors: [unknown],
      }),
    ).toBe(false);
  });

  test("a published read of the index is not listed as a dataset that does not publish", async () => {
    const store = new QualityStore();
    mfRun(store, 19, [[1, "error", "error_other", at(18), null]]);
    const line = await row(store, "moneyforward-me");
    expect(line.notPublishing.map((entry) => entry.dataset)).not.toContain("accounts-index");
    expect(line.providerLinkErrors).toHaveLength(1);
  });
});

/** Every page of the summary from offset 0, each valid, within its bytes and on the route's path. */
function pages(answer: CollectionStatus): CollectionStatusSummary[] {
  const out: CollectionStatusSummary[] = [];
  for (let offset: number | null = 0; offset !== null; offset = out.at(-1)!.coverage.nextOffset) {
    const page = collectionStatusSummary(answer, offset);
    expect(validCollectionStatusSummary(page)).toBe(true);
    expect(validApiResponse("/api/collection-quality", page)).toBe(true);
    expect(validApiResponse("/api/collection-quality", page, "summary")).toBe(true);
    expect(validApiResponse("/api/collection-quality", page, "full")).toBe(false);
    expect(pageReadAnswerBytes(page)).toBeLessThanOrEqual(COLLECTION_QUALITY_SUMMARY_BYTES);
    out.push(page);
  }
  return out;
}

/** The full line a summary line stands for, its never conclusive checks by name only. */
function expanded(line: CollectionStatusSummary["sources"][number]) {
  return {
    job: line.job,
    source: line.source === undefined ? line.job : line.source,
    enabled: line.state !== "disabled",
    lastRun: line.lastRun,
    lastSuccessAt: line.lastSuccessAt,
    failuresSinceSuccess: line.failuresSinceSuccess ?? 0,
    failureCode: line.failureCode ?? null,
    state: line.state,
    notPublishing: line.notPublishing ?? [],
    uses: line.uncollectedUse ?? [],
    never: line.neverConclusive ?? [],
    capturedAt: line.providerLinksCapturedAt,
    errors: line.providerLinkErrors ?? [],
    updates: line.providerLinkUpdates ?? [],
  };
}
function comparable(row: CollectionStatusRow) {
  const {
    uncollectedUse = [],
    providerLinksCapturedAt,
    providerLinkErrors = [],
    providerLinkUpdates = [],
    ...rest
  } = row;
  return {
    ...rest,
    uses: uncollectedUse.filter((entry) => entry.checkedAt !== null),
    never: uncollectedUse.filter((entry) => entry.checkedAt === null).map((entry) => entry.check),
    capturedAt: providerLinksCapturedAt,
    errors: providerLinkErrors,
    updates: providerLinkUpdates,
  };
}

describe("the summary is held to 8 KB (ADR 0045, amendment 2026-12-25)", () => {
  test("every configured job with history, not-publishing datasets and links in error", async () => {
    const store = new QualityStore();
    const jobs = store.all<{ id: string }>(
      "SELECT id FROM collection_schedules WHERE kind <> 'processor' ORDER BY id",
    );
    for (const { id } of jobs)
      for (let day = 1; day <= 19; day += 1)
        store.occurrence(id, {
          nominalAt: at(day),
          startedAt: at(day, "21:00:00.587"),
          finishedAt: at(day, "21:04:11.123"),
          status: day % 3 === 0 ? "failed" : "completed",
          ...(day % 3 === 0 ? { failureCode: "human_required_session_refresh" } : {}),
        });
    // Three Vpass card units and two GLOBAL PASS months that stopped publishing.
    for (const unit of ["card-a", "card-b", "card-c"]) {
      const good = store.run({
        source: "vpass",
        at: at(2),
        units: { [unit]: { outcome: "success" } },
        artifacts: [{ key: "months/209901/top-001.json", dataset: "statement-page", unit }],
      });
      store.parse(good.artifacts[0]!, "vpass-statement-page", { kind: "published" });
      store.run({
        source: "vpass",
        at: at(19),
        outcome: "partial",
        units: { [unit]: { outcome: "partial", code: "stated_total_mismatch" } },
        artifacts: [
          { key: "months/209901/top-001.json", dataset: "statement-page", unit },
          { key: "credit/authori.json", dataset: "credit-authori", unit },
        ],
      });
    }
    const months = store.run({
      source: "global-pass",
      at: at(3),
      artifacts: ["2099-01", "2098-12"].map((month) => ({
        key: `activity-${month}.html`,
        dataset: "globalpass-activity",
      })),
    });
    for (const artifact of months.artifacts)
      store.parse(artifact, "global-pass-activity", { kind: "published" });
    store.run({
      source: "global-pass",
      at: at(19),
      outcome: "partial",
      artifacts: ["2099-01", "2098-12"].map((month) => ({
        key: `activity-${month}.html`,
        dataset: "globalpass-activity",
      })),
    });
    // Four MoneyForward links in error, each named by a v2 unit (ADR 0132).
    const units = [1, 2, 3, 4].map((n) => `moneyforward-account-v2-${String(n).repeat(64)}`);
    const index = store.run({
      source: "moneyforward-me",
      at: at(19),
      units: Object.fromEntries(units.map((key) => [key, { outcome: "success" as const }])),
      artifacts: [
        { key: "accounts.html", dataset: "accounts-index" },
        ...units.map((unit, i) => ({
          key: `account-detail-0${i + 1}.html`,
          dataset: "account-detail",
          unit,
        })),
      ],
    });
    const linkParse = store.parse(index.artifacts[0]!, "moneyforward-link-status", {
      kind: "published",
    })!;
    for (const ordinal of [1, 2, 3, 4])
      store.db.run(
        `INSERT INTO aggregator_link_status_observations(parse_run_id,ordinal,link_state,reason,
           provider_last_fetched_at,provider_failed_at,observed_at,raw_locator)
         VALUES(?,?,'error','setting_error_access_expired',?,?,?,?)`,
        [
          linkParse,
          ordinal,
          at(2, "17:45:00.000"),
          at(10, "17:31:00.000"),
          at(19),
          `row-${ordinal}`,
        ],
      );
    const answer = await status(store, usageChecks);
    expect(answer.sources.some((entry) => (entry.uncollectedUse ?? []).length > 0)).toBe(true);
    expect(
      answer.sources.find((entry) => entry.job === "moneyforward-me")!.providerLinkErrors,
    ).toHaveLength(4);
    expect(answer.sources.length).toBeGreaterThanOrEqual(17);
    expect(answer.sources.some((entry) => entry.notPublishing.length > 0)).toBe(true);
    const summary = pages(answer);
    const lines = summary.flatMap((page) => page.sources);
    // Every job is on one line, the ones that need somebody first, with
    // everything the full answer lists.
    expect(lines.map((line) => line.state)).toEqual(
      COLLECTION_STATUS_URGENCY.flatMap((state) =>
        answer.sources.filter((entry) => entry.state === state).map(() => state),
      ),
    );
    expect(lines.map(expanded).sort((a, b) => (a.job < b.job ? -1 : 1))).toEqual(
      answer.sources.map(comparable),
    );
    for (const page of summary)
      expect(page.states).toEqual(
        Object.fromEntries(
          COLLECTION_STATUS_URGENCY.map((state) => [
            state,
            answer.sources.filter((entry) => entry.state === state).length,
          ]),
        ) as CollectionStatusSummary["states"],
      );
  });

  test("every usage check unanswered at once stays on one page with room to spare", async () => {
    const store = new QualityStore();
    store.db.run("UPDATE collection_schedules SET enabled=1 WHERE supported=1");
    for (const { id } of store.all<{ id: string }>("SELECT id FROM collection_schedules"))
      store.occurrence(id, {
        nominalAt: at(19),
        startedAt: at(19, "21:00:00.587"),
        finishedAt: at(19, "21:04:11.123"),
        status: "completed",
      });
    const answer = await status(store, usageChecks);
    const names = Object.values(USAGE_CHECKS)
      .flat()
      .map((entry) => entry.check);
    const summary = pages(answer);
    const page = summary[0]!;
    const named = page.sources.flatMap((line) => line.neverConclusive ?? []);
    expect(summary).toHaveLength(1);
    expect(named.length).toBeGreaterThan(0);
    expect(named.every((name) => names.includes(name))).toBe(true);
    expect(page.sources.flatMap((line) => line.uncollectedUse ?? [])).toEqual([]);
    console.log(
      `status summary: ${page.sources.length} jobs, ${named.length} never conclusive, ${pageReadAnswerBytes(page)} bytes`,
    );
    // Room for about twice the jobs and checks of today.
    expect(pageReadAnswerBytes(page)).toBeLessThan(COLLECTION_QUALITY_SUMMARY_BYTES * 0.75);
  });

  test("what does not fit follows on the next page, urgent jobs first", () => {
    const line = (job: string, state: CollectionStatusRow["state"]): CollectionStatusRow => ({
      job,
      source: job,
      enabled: state !== "disabled",
      lastRun: { at: at(19), status: state === "failing" ? "failed" : "completed" },
      lastSuccessAt: at(18),
      failuresSinceSuccess: state === "failing" ? 1 : 0,
      failureCode: state === "failing" ? "collection_failed" : null,
      state,
      notPublishing:
        state === "degraded"
          ? Array.from({ length: 12 }, (_, index) => ({
              dataset: `dataset-${String(index).padStart(2, "0")}`,
              units: 1,
              newestParsedCapture: null,
              ageDays: 9,
              reasons: ["run_not_successful", "parse_pending"],
            }))
          : [],
    });
    const answer: CollectionStatus = {
      apiVersion: 1,
      view: "status",
      asOf: AS_OF,
      sources: [
        ...["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => line(`${id}-stale`, "degraded")),
        line("x-off", "disabled"),
        line("y-ok", "ok"),
        line("z-down", "failing"),
      ],
    };
    expect(validCollectionStatus(answer)).toBe(true);
    const summary = pages(answer);
    expect(summary.length).toBeGreaterThan(1);
    expect(summary[0]!.sources[0]!.job).toBe("z-down");
    expect(summary.flatMap((page) => page.sources.map((entry) => entry.job))).toEqual([
      "z-down",
      ..."abcdefgh".split("").map((id) => `${id}-stale`),
      "y-ok",
      "x-off",
    ]);
    expect(summary[0]!.states).toEqual({
      "needs-owner": 0,
      failing: 1,
      degraded: 8,
      ok: 1,
      disabled: 1,
    });
    // A default is left out; past the last line a page is empty, never an error.
    expect(summary.at(-1)!.sources.at(-1)).toEqual({
      job: "x-off",
      state: "disabled",
      lastRun: { at: at(19), status: "completed" },
      lastSuccessAt: at(18),
    });
    const past = collectionStatusSummary(answer, 11);
    expect(validCollectionStatusSummary(past)).toBe(true);
    expect(past).toMatchObject({ sources: [], coverage: { lines: 11, nextOffset: null } });
    // A line no page can hold is refused, never cut; the full answer lists it.
    const wide = line("a-stale", "degraded");
    wide.notPublishing = Array.from({ length: 80 }, (_, index) => ({
      ...wide.notPublishing[0]!,
      dataset: `dataset-${String(index).padStart(3, "0")}`,
    }));
    expect(() => collectionStatusSummary({ ...answer, sources: [wide] })).toThrow(
      CollectionQualityLimitError,
    );
  });

  test("a disabled job keeps an answered check in its line", () => {
    const answer: CollectionStatus = {
      apiVersion: 1,
      view: "status",
      asOf: AS_OF,
      sources: [
        {
          job: "myjcb",
          source: "myjcb",
          enabled: false,
          lastRun: null,
          lastSuccessAt: null,
          failuresSinceSuccess: 0,
          failureCode: null,
          state: "disabled",
          notPublishing: [],
          uncollectedUse: [
            {
              check: "gift-card",
              type: "reward_balance",
              issue: 1251,
              state: "in_use",
              checkedAt: at(9),
            },
          ],
        },
      ],
    };
    expect(validCollectionStatus(answer)).toBe(true);
    expect(pages(answer)[0]!.sources).toEqual([
      {
        job: "myjcb",
        state: "disabled",
        lastRun: null,
        lastSuccessAt: null,
        uncollectedUse: answer.sources[0]!.uncollectedUse!,
      },
    ]);
    // A requested run that could not tell: named, and still not late.
    answer.sources[0]!.uncollectedUse![0] = {
      ...answer.sources[0]!.uncollectedUse![0]!,
      state: "overdue",
      checkedAt: null,
    };
    expect(validCollectionStatus(answer)).toBe(true);
    expect(pages(answer)[0]!.sources).toEqual([
      {
        job: "myjcb",
        state: "disabled",
        lastRun: null,
        lastSuccessAt: null,
        neverConclusive: ["gift-card"],
      },
    ]);
  });

  test("the wire check refuses a page that contradicts itself", async () => {
    const page = collectionStatusSummary(await status(new QualityStore()));
    const [first, second] = page.sources;
    const ok = page.sources.findIndex((line) => line.state === "ok");
    const off = page.sources.findIndex((line) => line.state === "disabled");
    expect(Math.min(ok, off)).toBeGreaterThanOrEqual(0);
    const changed = (index: number, change: object) => ({
      ...page,
      sources: page.sources.map((line, at) => (at === index ? { ...line, ...change } : line)),
    });
    const entry = (dataset: string) => ({
      dataset,
      units: 1,
      newestParsedCapture: null,
      ageDays: 0,
      reasons: ["parse_pending"],
    });
    // The two helpers' unchanged and in-order cases pass.
    expect(validCollectionStatusSummary(changed(ok, {}))).toBe(true);
    expect(
      validCollectionStatusSummary(changed(ok, { notPublishing: [entry("a"), entry("b")] })),
    ).toBe(true);
    for (const wrong of [
      { ...page, detail: "full" },
      { ...page, sources: [second, first, ...page.sources.slice(2)] },
      { ...page, states: { ...page.states, ok: page.states.ok + 1 } },
      { ...page, coverage: { ...page.coverage, truncated: true, nextOffset: 1 } },
      { ...page, sources: [{ ...first, source: first!.job }, ...page.sources.slice(1)] },
      { ...page, sources: [{ ...first, failuresSinceSuccess: 1 }, ...page.sources.slice(1)] },
      { ...page, sources: [{ ...first, neverConclusive: [] }, ...page.sources.slice(1)] },
      changed(ok, { neverConclusive: ["gift-card"] }),
      changed(ok, { failuresSinceSuccess: 1, failureCode: "collection_failed" }),
      changed(ok, { notPublishing: [entry("b"), entry("a")] }),
      changed(off, { providerLinksCapturedAt: at(9) }),
      // Past the bytes a client shows, though each line is valid.
      changed(ok, {
        notPublishing: Array.from({ length: 90 }, (_, index) =>
          entry(`dataset-${String(index).padStart(3, "0")}`),
        ),
      }),
    ])
      expect(validCollectionStatusSummary(wrong)).toBe(false);
  });

  test("reads only: the store is unchanged after the summary too", async () => {
    const store = new QualityStore();
    const before = store.all("SELECT count(*) AS n FROM collection_schedule_occurrences");
    pages(await status(store));
    expect(store.all("SELECT count(*) AS n FROM collection_schedule_occurrences")).toEqual(before);
  });

  test("reads only: the store is unchanged", async () => {
    const store = new QualityStore();
    store.occurrence("myjcb", {
      nominalAt: at(11),
      status: "failed",
      failureCode: "collection_failed",
    });
    const before = store.all("SELECT count(*) AS n FROM collection_schedule_occurrences");
    await status(store);
    expect(store.all("SELECT count(*) AS n FROM collection_schedule_occurrences")).toEqual(before);
    expect(store.all("SELECT status, failure_code FROM collection_schedule_occurrences")).toEqual([
      { status: "failed", failure_code: "collection_failed" },
    ]);
  });
});

describe("usage checks (ADR 0152)", () => {
  const CHECKS: Record<string, readonly UsageCheck[]> = {
    myjcb: [
      { check: "card-loan", type: "balance", issue: 444 },
      { check: "gift-card", type: "reward_balance", issue: 1251 },
    ],
  };
  const line = async (
    store: QualityStore,
    job = "myjcb",
    checks: Record<string, readonly UsageCheck[]> = CHECKS,
  ) => {
    const result = await queryCollectionQualityStatus(executor(store), {
      asOf: AS_OF,
      checksOf: (source) => checks[source] ?? [],
    });
    expect(validCollectionStatus(result)).toBe(true);
    return result.sources.find((entry) => entry.job === job)!;
  };
  /** One run's answers, by check or `check/scope`. */
  const answered = (
    store: QualityStore,
    time: string,
    answers: Record<string, "unused" | "in_use" | "unreadable">,
    source = "myjcb",
  ) =>
    recordUsageCheckAnswers(
      sqliteD1(store.db),
      source,
      time,
      Object.entries(answers).map(([key, result]) => {
        const [check, scope = ""] = key.split("/") as [string, string?];
        return { check, scope, result };
      }),
    );
  /** A store in which `gift-card` was read as unused, so only `card-loan` varies. */
  const storeWith = async () => {
    const store = new QualityStore();
    await answered(store, at(19), { "gift-card": "unused" });
    return store;
  };

  test("a check no run ever answered degrades the job; a source without checks has no list", async () => {
    const store = await storeWith();
    expect(await line(store)).toMatchObject({
      state: "degraded",
      uncollectedUse: [
        { check: "card-loan", type: "balance", issue: 444, state: "overdue", checkedAt: null },
      ],
    });
    expect((await line(store, "sony-bank")).uncollectedUse).toBeUndefined();
  });

  test("an account no run could read degrades every enabled job of its source", async () => {
    const store = new QualityStore();
    store.db.run(
      "UPDATE collection_schedules SET enabled=1 WHERE id IN ('mufg-card','mufg-card-2')",
    );
    const checks = USAGE_CHECKS["mufg-card"]!.slice(0, 1);
    const { check } = checks[0]!;
    const states = async () =>
      (await status(store, (source) => (source === "mufg-card" ? checks : []))).sources
        .filter((entry) => entry.source === "mufg-card")
        .map((entry) => [entry.job, entry.state]);
    await answered(
      store,
      at(19),
      { [`${check}/a`]: "unused", [`${check}/b`]: "unreadable" },
      "mufg-card",
    );
    expect(await states()).toEqual([
      ["mufg-card", "degraded"],
      ["mufg-card-2", "degraded"],
      ["mufg-card-3", "disabled"],
    ]);
    await answered(store, at(20), { [`${check}/b`]: "unused" }, "mufg-card");
    expect(await states()).toEqual([
      ["mufg-card", "ok"],
      ["mufg-card-2", "ok"],
      ["mufg-card-3", "disabled"],
    ]);
  });

  test("the view reads the real sources' checks when it is given none", async () => {
    const store = new QualityStore();
    const read = async () =>
      (await queryCollectionQualityStatus(executor(store), { asOf: AS_OF })).sources.find(
        (entry) => entry.job === "moneyforward-me",
      )!.uncollectedUse;
    const { check } = USAGE_CHECKS["moneyforward-me"]![0]!;
    expect(await read()).toMatchObject([{ check, state: "overdue", checkedAt: null }]);
    const answers = { [`${check}/bank-a`]: "unused", [`${check}/bank-b`]: "in_use" } as const;
    await answered(store, at(19), answers, "moneyforward-me");
    expect(await read()).toMatchObject([{ check, state: "in_use", checkedAt: at(19) }]);
  });

  test("an unused answer lists nothing; one in use degrades the job until a run reads unused", async () => {
    const store = await storeWith();
    await answered(store, at(10), { "card-loan": "unused" });
    expect(await line(store)).toMatchObject({ state: "ok", uncollectedUse: [] });
    await answered(store, at(11), { "card-loan": "in_use" });
    expect(await line(store)).toMatchObject({
      state: "degraded",
      uncollectedUse: [{ check: "card-loan", state: "in_use", checkedAt: at(11) }],
    });
    await answered(store, at(12), { "card-loan": "unused" });
    expect(await line(store)).toMatchObject({ state: "ok", uncollectedUse: [] });
  });

  test("an unreadable answer is listed alone, and does not take back one in use", async () => {
    const store = await storeWith();
    await answered(store, at(10), { "card-loan": "unused" });
    await answered(store, at(11), { "card-loan": "unreadable" });
    expect(await line(store)).toMatchObject({
      state: "ok",
      uncollectedUse: [{ check: "card-loan", state: "unreadable", checkedAt: at(11) }],
    });
    await answered(store, at(12), { "card-loan": "in_use" });
    await answered(store, at(13), { "card-loan": "unreadable" });
    expect(await line(store)).toMatchObject({
      state: "degraded",
      uncollectedUse: [{ check: "card-loan", state: "in_use", checkedAt: at(12) }],
    });
  });

  test("the newest completed run decides, whatever order the runs are registered in", async () => {
    const store = await storeWith();
    await answered(store, at(12), { "card-loan": "in_use" });
    await answered(store, at(10), { "card-loan": "unused" });
    await answered(store, at(11), { "card-loan": "unreadable" });
    expect((await line(store)).uncollectedUse).toMatchObject([
      { state: "in_use", checkedAt: at(12) },
    ]);
    // Registered late, an answer between the two held ones still counts.
    await answered(store, at(15), { "card-loan": "unreadable" });
    await answered(store, at(14), { "card-loan": "unused" });
    expect((await line(store)).uncollectedUse).toMatchObject([
      { state: "unreadable", checkedAt: at(15) },
    ]);
  });

  test("a check that cannot tell for 35 days is overdue; one in use does not age", async () => {
    const store = await storeWith();
    const last = "2098-12-15T21:00:00.000Z"; // 2098-12-16 in Tokyo, 35 days before
    await answered(store, last, { "card-loan": "unused" });
    await answered(store, at(18), { "card-loan": "unreadable" });
    expect((await line(store)).uncollectedUse).toMatchObject([{ state: "unreadable" }]);
    const older = await storeWith();
    const before = "2098-12-14T21:00:00.000Z";
    await answered(older, before, { "card-loan": "unused" });
    await answered(older, at(18), { "card-loan": "unreadable" });
    expect(await line(older)).toMatchObject({
      state: "degraded",
      uncollectedUse: [{ check: "card-loan", state: "overdue", checkedAt: before }],
    });
    const used = await storeWith();
    await answered(used, before, { "card-loan": "in_use" });
    expect((await line(used)).uncollectedUse).toMatchObject([
      { state: "in_use", checkedAt: before },
    ]);
  });

  test("scopes are kept apart, one in use is enough, and a scope that stops is noticed before it is dropped", async () => {
    const store = await storeWith();
    await answered(store, at(11), { "card-loan/card-1": "in_use" });
    await answered(store, at(12), { "card-loan/card-2": "unused" });
    expect((await line(store)).uncollectedUse).toMatchObject([
      { check: "card-loan", state: "in_use", checkedAt: at(11) },
    ]);
    // card-2 answered at Tokyo 2099-01-13; 2098-11-04 is 70 days before it.
    const day70 = "2098-11-03T21:00:00.000Z";
    const day71 = "2098-11-02T21:00:00.000Z";
    for (const [last, result, expected] of [
      [day70, "unused", [{ state: "overdue", checkedAt: day70 }]],
      [day70, "in_use", [{ state: "in_use", checkedAt: day70 }]],
      [day71, "unused", []],
      [day71, "in_use", []],
    ] as const) {
      const stopped = await storeWith();
      await answered(stopped, last, { "card-loan/card-1": result });
      await answered(stopped, at(12), { "card-loan/card-2": "unused" });
      expect(await line(stopped)).toMatchObject({
        state: expected.length > 0 ? "degraded" : "ok",
        uncollectedUse: expected,
      });
    }
  });

  test("failures outrank it, and a disabled job keeps its list and its state", async () => {
    const store = await storeWith();
    await answered(store, at(11), { "card-loan": "in_use" });
    store.occurrence("myjcb", {
      nominalAt: at(12),
      status: "failed",
      failureCode: "collection_failed",
    });
    expect((await line(store)).state).toBe("failing");
    store.db.query("UPDATE collection_schedules SET enabled = 0 WHERE id = 'myjcb'").run();
    expect(await line(store)).toMatchObject({
      state: "disabled",
      uncollectedUse: [{ check: "card-loan", state: "in_use" }],
    });
  });

  test("a disabled job lists a check only once a run has answered it", async () => {
    const store = await storeWith();
    store.db.query("UPDATE collection_schedules SET enabled = 0 WHERE id = 'myjcb'").run();
    expect(await line(store)).toMatchObject({ state: "disabled", uncollectedUse: [] });
    // A requested run that could not tell.
    await answered(store, at(11), { "card-loan": "unreadable" });
    expect(await line(store)).toMatchObject({
      state: "disabled",
      uncollectedUse: [{ check: "card-loan", state: "overdue", checkedAt: null }],
    });
  });

  test("the read searches the held answers by source", () => {
    const plan = new QualityStore().db
      .query(`EXPLAIN QUERY PLAN ${USAGE_CHECKS_SQL}`)
      .all('["myjcb"]') as { detail: string }[];
    expect(plan.map((row) => row.detail).join("\n")).toMatch(
      /SEARCH state USING PRIMARY KEY \(source_id=\?\)/u,
    );
  });
});
