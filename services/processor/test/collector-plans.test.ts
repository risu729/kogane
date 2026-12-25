// Every shared-R2 collector's real run plan, registered end to end (ADR 0021).
//
// Each case below calls the collector's own `*RunPlan` function — the code the
// deployed Worker runs, not a hand-written terminal — with synthetic inputs in
// the shapes the collector produces, persists the plan with the collection
// writer into an in-memory R2, and registers it through the Processor's
// in-process port against the whole CORE schema plus the operator bootstrap
// (`infra/bootstrap/ingest-clients.sql`). A case passes only when the run is
// registered, sealed and unblocked with every artifact catalogued.
//
// This is the test whose absence let every shared-R2 source except Mizuho stop
// registering on 2026-09-12: the collectors' own suites read their terminals,
// and the Processor's suite registered a synthetic vocabulary, so a derived
// artifact with no stated lineage (`artifact_lineage_unstated`) and a unit
// count that left out the run manifest (`run_inventory_incomplete` at the
// seal) were each correct on one side and refused on the other.
//
// Everything is synthetic. No amount, merchant, account label or date here is
// a production value; the bodies are placeholders in the observed shapes.
import { beforeAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { fullCoreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { splitSqlStatements } from "../../../packages/storage-d1/src/migrations.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { persistRun, type PersistRunPlan } from "../../../packages/collection/src/writer.ts";
import { sha256Hex } from "../../../packages/collection/src/digest.ts";
import { registerCollectionRun, type CollectionEnv } from "../src/collection/index.ts";
import { unitParseable } from "../../../packages/read-model/src/concepts.ts";
import { sanitizeMizuhoPage } from "../../../packages/parsers/src/parsers/mizuho-html.ts";
import { mizuhoAccountHtml } from "../../../packages/parsers/test/mizuho-fixture.ts";
import { buildSharedRunPlan as globalPassRunPlan } from "../../collector-globalpass/src/shared-collection.ts";
import {
  GLOBALPASS_DATASET,
  GLOBALPASS_MEDIA_TYPE,
  GLOBALPASS_PAGINATION_STATUS,
  GLOBALPASS_SCHEMA_VERSION,
  type CollectionManifest as GlobalPassManifest,
} from "../../collector-globalpass/src/model.ts";
import { mizuhoRunPlan } from "../../collector-mizuho/src/storage.ts";
import { mobileSuicaRunPlan } from "../../collector-mobile-suica/src/shared-run.ts";
import { moneyForwardRunPlan } from "../../collector-moneyforward/src/shared-collection.ts";
import { myJcbRunPlan } from "../../collector-myjcb/src/shared-collection.ts";
import { sbiRunPlan } from "../../collector-sbi-securities/src/shared-run.ts";
import {
  collectHistoryArtifacts,
  foreignHistoryRange,
  historyYearStart,
} from "../../collector-sbi-securities/src/history-windows.ts";
import { sbiForeignTradeRecords } from "../../../packages/parsers/src/parsers/sbi-foreign-trade-records.ts";
import { FIXTURES_ROOT } from "../../../packages/parsers/test/fixture-root.ts";
import { buildSharedRunPlan as sbiShinseiRunPlan } from "../../collector-sbi-shinsei/src/shared-collection.ts";
import { buildSharedRunPlan as sbiVcTradeRunPlan } from "../../collector-sbi-vc-trade/src/shared-collection.ts";
import type { CollectionManifest as SbiVcTradeManifest } from "../../collector-sbi-vc-trade/src/types.ts";
import { buildSharedRunPlan as smbcDirectRunPlan } from "../../collector-smbc-direct/src/shared-collection.ts";
import type {
  BackfillManifest,
  StoredArtifact as SmbcStoredArtifact,
} from "../../collector-smbc-direct/src/types.ts";
import { sonyBankRunPlan } from "../../collector-sony-bank/src/shared-collection.ts";
import { buildSharedRunPlan as stGeorgeRunPlan } from "../../collector-st-george/src/shared-collection.ts";
import { snapshot as stGeorgeSnapshot } from "../../collector-st-george/test/fixture.ts";
import { vpassCardRunPlan } from "../../collector-vpass/src/shared-collection.ts";
import { vPointPayOfferRunPlan, vPointRunPlan } from "../../collector-vpoint/src/shared-run.ts";
import { prepareVPointPayOffer } from "../../collector-vpoint/src/vpoint-pay-offer.ts";
import { vPointPayNotificationEvent } from "../../../packages/parsers/src/parsers/v-point-pay.ts";

// The first build of the migrated CORE image runs every migration; pay it
// here under its own budget, not inside whichever test first asks for a copy
// (see packages/storage-d1/test/sqlite.ts).
beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);

const CLIENT = "processor-shared-r2";
const RUN_ID = "00000000-0000-4000-8000-000000000000";
const STARTED_AT = "2026-09-01T00:00:00.000Z";
const COMPLETED_AT = "2026-09-01T00:05:00.000Z";
const encoder = new TextEncoder();

interface Harness {
  db: Database;
  bucket: FakeR2Bucket;
  env: CollectionEnv;
}

function harness(): Harness {
  const db = fullCoreDatabase();
  // The registry exactly as an operator applies it: every route is the
  // declared one, nothing is inserted for the test's convenience.
  const bootstrap = readFileSync(
    new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url),
    "utf8",
  );
  for (const statement of splitSqlStatements(bootstrap)) db.exec(statement);
  const bucket = new FakeR2Bucket();
  return {
    db,
    bucket,
    env: {
      DB: sqliteD1(db) as CollectionEnv["DB"],
      EVIDENCE: bucket as unknown as CollectionEnv["EVIDENCE"],
      SHARED_R2_INGEST_ENABLED: "true",
      COLLECTION_INGEST_CLIENT: CLIENT,
      COLLECTION_DATA_BUCKET: "kogane-raw-evidence",
      COLLECTION_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    },
  };
}

/** The producer the Processor's route for this terminal source accepts. */
function routeProducer(source: string): string {
  return `collector-${source}`;
}

interface Registered {
  roles: string[];
  units: { unit_key: string; artifacts: number; declared: number | null }[];
  /** Distinct parser datasets the registration gave the run's artifacts. */
  datasets: (string | null)[];
  /** The run's status in `observation_fetch_runs`, the one the parse gate reads. */
  runStatus: string;
  /** Each unit's terminal-report failure code, by unit key (null when none). */
  unitFailureCodes: (string | null)[];
  artifactRanges: { artifact_key: string; start_value: string; end_value: string }[];
  /** Artifacts with a dataset the Worker's parse gate (`unitParseable`) admits. */
  parseEligible: number;
}

/**
 * What each source's successful plan registered as, filled by `registerPlan`
 * and read by the last test (ADR 0026). Tests in one file run in order.
 */
const registeredStatus = new Map<string, string>();

/**
 * Persist the plan as the collector would and register it. Asserts the whole
 * contract: registered, sealed, not blocked, every artifact catalogued.
 */
async function registerPlan(plan: PersistRunPlan, expectedArtifacts: number): Promise<Registered> {
  const { run } = plan;
  const { source } = run;
  // The producer the collector names is the one its route declares (ADR 0014);
  // nothing here is stubbed.
  expect(run.producer).toBe(routeProducer(source));
  expect(plan.artifacts).toHaveLength(expectedArtifacts);

  const h = harness();
  const persisted = await persistRun(h.bucket, plan);
  expect(persisted.outcome).toBe("persisted");
  let result = await registerCollectionRun(h.env, { source, runId: run.runId });
  // Window ranges and their descriptors can require several normal bounded
  // registration invocations. Resume only `pending`, never a refusal/error.
  for (let step = 0; result.outcome === "pending" && step < 4; step++)
    result = await registerCollectionRun(h.env, { source, runId: run.runId });
  expect(result).toMatchObject({ outcome: "registered", artifacts: expectedArtifacts });
  if (result.outcome !== "registered") throw new Error(`unreachable: ${result.outcome}`);

  const count = (sql: string, ...binds: unknown[]): number =>
    (h.db.query(sql).get(...(binds as never[])) as { n: number }).n;
  expect(
    count("SELECT count(*) AS n FROM fetch_run_seals WHERE fetch_run_id=?", result.fetchRunId),
  ).toBe(1);
  expect(
    count("SELECT count(*) AS n FROM fetch_artifacts WHERE fetch_run_id=?", result.fetchRunId),
  ).toBe(expectedArtifacts);
  expect(count("SELECT count(*) AS n FROM collection_runs WHERE blocked_code IS NOT NULL")).toBe(0);
  expect(
    count("SELECT count(*) AS n FROM collection_run_stages WHERE state IN ('blocked','retryable')"),
  ).toBe(0);
  // Every derived artifact says what it was derived from: a step, and either a
  // link to a kept input or the statement that the input was not kept.
  expect(
    count(
      `SELECT count(*) AS n FROM fetch_artifacts a
        WHERE a.fetch_run_id=? AND a.artifact_role='collector_derived'
          AND (a.lineage_disposition NOT IN ('linked','source_bytes_not_available')
               OR NOT EXISTS (SELECT 1 FROM artifact_transform_steps t WHERE t.fetch_artifact_id=a.id))`,
      result.fetchRunId,
    ),
  ).toBe(0);
  // A collector's own run manifest belongs to the run, never to one unit.
  expect(
    count(
      `SELECT count(*) AS n FROM fetch_artifacts
        WHERE fetch_run_id=? AND artifact_role='collector_manifest' AND fetch_unit_id IS NOT NULL`,
      result.fetchRunId,
    ),
  ).toBe(0);

  const roles = (
    h.db
      .query(
        "SELECT artifact_role||'/'||payload_fidelity||'/'||lineage_disposition AS shape FROM fetch_artifacts WHERE fetch_run_id=? GROUP BY shape ORDER BY shape",
      )
      .all(result.fetchRunId) as { shape: string }[]
  ).map((row) => row.shape);
  const units = h.db
    .query(
      `SELECT u.unit_key,
              (SELECT count(*) FROM fetch_artifacts a WHERE a.fetch_unit_id=u.id) AS artifacts,
              r.declared_artifact_count AS declared
         FROM fetch_units u
         JOIN fetch_unit_reports r ON r.fetch_unit_id=u.id AND r.report_kind='terminal'
        WHERE u.fetch_run_id=? ORDER BY u.unit_key`,
    )
    .all(result.fetchRunId) as Registered["units"];
  for (const unit of units) expect(unit.artifacts).toBe(unit.declared!);
  const datasets = (
    h.db
      .query("SELECT DISTINCT dataset FROM fetch_artifacts WHERE fetch_run_id=? ORDER BY dataset")
      .all(result.fetchRunId) as { dataset: string | null }[]
  ).map((row) => row.dataset);
  const runStatus = (
    h.db.query("SELECT status FROM observation_fetch_runs WHERE id=?").get(result.fetchRunId) as {
      status: string;
    }
  ).status;
  registeredStatus.set(source, runStatus);
  const unitFailureCodes = (
    h.db
      .query(
        `SELECT r.safe_failure_code AS code
           FROM fetch_units u
           JOIN fetch_unit_reports r ON r.fetch_unit_id=u.id AND r.report_kind='terminal'
          WHERE u.fetch_run_id=? ORDER BY u.unit_key`,
      )
      .all(result.fetchRunId) as { code: string | null }[]
  ).map((row) => row.code);
  const artifactRanges = h.db
    .query(
      "SELECT a.artifact_key,r.start_value,r.end_value FROM artifact_ranges r JOIN fetch_artifacts a ON a.id=r.fetch_artifact_id WHERE a.fetch_run_id=? ORDER BY a.artifact_key",
    )
    .all(result.fetchRunId) as Registered["artifactRanges"];
  const parseEligible = count(
    `SELECT count(*) AS n FROM observation_fetch_artifacts a
       JOIN observation_fetch_runs r ON r.id=a.fetch_run_id
      WHERE a.fetch_run_id=? AND a.dataset IS NOT NULL
        AND ${unitParseable.policyPredicate("r", "a")}`,
    result.fetchRunId,
  );
  return { roles, units, datasets, runStatus, unitFailureCodes, artifactRanges, parseEligible };
}

// --- Sources that registered before this change -------------------------------

test("mizuho-bank: sanitized pages register and seal", async () => {
  const body = sanitizeMizuhoPage(mizuhoAccountHtml());
  const plan = await mizuhoRunPlan({
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    version: "1.0.0",
    artifacts: [
      {
        artifactKey: "account-list.html",
        unitKey: "account-list",
        dataset: "mizuho-account-list-html",
        body,
        mediaType: "text/html",
        partial: false,
      },
    ],
    failedUnits: [],
    partial: false,
    failed: false,
  });
  const registered = await registerPlan(plan, 1);
  expect(registered.roles).toEqual([
    "sanitized_provider_capture/transformed/source_not_retained_for_security",
  ]);
});

test("mobile-suica: the redacted page, its extraction and the summary register and seal", async () => {
  const plan = await mobileSuicaRunPlan({
    runId: RUN_ID,
    producerVersion: "mobile-suica-worker-v1",
    attemptId: "attempt-0000",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    asOfDateJst: "2099-01-01",
    complete: true,
    artifacts: [
      {
        dataset: "sf-history-html",
        filename: "sf-history-page-0001.html",
        mediaType: "text/html; charset=Shift_JIS",
        body: encoder.encode("<html>synthetic</html>"),
      },
      {
        dataset: "sf-history",
        filename: "sf-history.json",
        mediaType: "application/json",
        body: '{"synthetic":true}',
      },
      {
        dataset: "collection-summary",
        filename: "collection-summary.json",
        mediaType: "application/json",
        body: '{"synthetic":"summary"}',
      },
    ],
    failureCodes: [],
  });
  const registered = await registerPlan(plan, 3);
  expect(registered.roles).toEqual([
    "collector_derived/transformed/linked",
    "collector_summary/generated/not_applicable",
    "sanitized_provider_capture/transformed/source_not_retained_for_security",
  ]);
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 3, declared: 3 }]);
});

test("st-george: the DOM projection and the run manifest register and seal", async () => {
  const plan = await stGeorgeRunPlan({
    runId: RUN_ID,
    attemptId: "attempt-0000",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    snapshot: stGeorgeSnapshot(),
    statements: {
      files: [
        {
          accountKey: stGeorgeSnapshot().accounts[0]!.accountKey,
          date: "2026-06-30",
          bytes: encoder.encode("%PDF-1.4 synthetic"),
        },
      ],
      result: "unused",
      missing: [],
      walked: {},
    },
  });
  const registered = await registerPlan(plan, 3);
  expect(registered.roles).toEqual([
    "collector_manifest/generated/not_applicable",
    "provider_export/exact/not_applicable",
    "sanitized_provider_capture/transformed/source_not_retained_for_security",
  ]);
});

test("smbc-direct: responses, their extractions and the run manifest register and seal", async () => {
  const prefix = `raw/smbc-direct/2026/09/01/${RUN_ID}`;
  const bytesByKey = new Map<string, Uint8Array>();
  const stored = async (
    dataset: SmbcStoredArtifact["dataset"],
    name: string,
    text: string,
    mediaType: string,
    range?: { start: string; end: string },
  ): Promise<SmbcStoredArtifact> => {
    const bytes = encoder.encode(text);
    const key = `${prefix}/${name}`;
    bytesByKey.set(key, bytes);
    return {
      dataset,
      key,
      mediaType,
      bytes: bytes.byteLength,
      sha256: await sha256Hex(bytes),
      ...(range ? { range } : {}),
    };
  };
  // Before STARTED_AT: only days finished in JST before acquisition are
  // complete coverage (issue 1178).
  const range = { start: "2026-08-01", end: "2026-08-31" };
  const manifest: BackfillManifest = {
    schemaVersion: "smbc-direct-backfill-worker-poc-v1",
    source: "smbc-direct",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    requestedRange: range,
    completedChunks: 1,
    totalChunks: 1,
    transactionCount: 0,
    artifacts: [
      await stored("balance-raw", "balance.raw.json.sjis", '{"b":"1"}', "application/json"),
      await stored(
        "balance-normalized",
        "balance.normalized.json",
        '{"a":"1"}',
        "application/json",
      ),
      await stored(
        "transactions-raw",
        "transactions/20260801-20260831.raw.json.sjis",
        '{"rows":[]}',
        "application/json",
        range,
      ),
      await stored(
        "transactions-normalized",
        "transactions/20260801-20260831.normalized.json",
        '{"transactions":[]}',
        "application/json",
        range,
      ),
    ],
    failureCodes: [],
    logoutSucceeded: true,
  };
  const plan = await smbcDirectRunPlan({
    manifest,
    manifestBytes: encoder.encode(JSON.stringify(manifest)),
    prefix,
    bytesByKey,
    identity: { attemptId: "attempt-0000" },
  });
  const registered = await registerPlan(plan, 5);
  expect(registered.roles).toEqual([
    "collector_derived/transformed/linked",
    "collector_manifest/generated/not_applicable",
    "provider_response/exact/not_applicable",
  ]);
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 4, declared: 4 }]);
});

// --- Sources blocked from 2026-09-12 until ADR 0021 ---------------------------

test("sbi-securities: original datasets state their extraction and register", async () => {
  const dataset = (name: string) => ({
    dataset: name,
    mediaType: "application/json" as const,
    body: { synthetic: name },
  });
  const plan = await sbiRunPlan({
    runId: RUN_ID,
    producerVersion: "sbi-securities-worker-v1",
    attemptId: "attempt-0000",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    scope: "all",
    window: { from: "2098-10-03", to: "2099-01-01" },
    artifacts: [
      dataset("domestic-cash-positions"),
      dataset("account-assets-current"),
      dataset("yen-detail-history"),
      dataset("domestic-trade-records"),
      dataset("foreign-cash-positions"),
      dataset("foreign-cash-balances"),
      dataset("foreign-trade-records"),
    ],
    failures: [],
  });
  const registered = await registerPlan(plan, 7);
  expect(registered.roles).toEqual(["collector_derived/transformed/source_bytes_not_available"]);
  expect(registered.units).toEqual([
    { unit_key: "cash-history-yen", artifacts: 1, declared: 1 },
    { unit_key: "domestic", artifacts: 3, declared: 3 },
    { unit_key: "foreign", artifacts: 3, declared: 3 },
  ]);
});

test("sbi-securities: every two-year execution window registers once with its own requested range", async () => {
  const to = "2099-12-31";
  const range = { from: historyYearStart(to), to };
  const domestic = await collectHistoryArtifacts({
    dataset: "domestic-trade-records",
    range,
    collect: async () => ({ records: [], hasMore: false }),
  });
  const foreign = await collectHistoryArtifacts({
    dataset: "foreign-trade-records",
    range: foreignHistoryRange(2, to),
    collect: async () => ({
      pages: [
        {
          checkJrNisaOpen: { opened: false },
          listTradeRecords: { page: { hasNextPage: false }, tradeRecords: [] },
        },
      ],
    }),
  });
  const artifacts = [...domestic, ...foreign];
  const plan = await sbiRunPlan({
    runId: RUN_ID,
    producerVersion: "synthetic-history-v1",
    attemptId: "attempt-history",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    scope: "all",
    artifacts,
    failures: [],
  });
  const registered = await registerPlan(plan, 26);
  expect(registered.units).toEqual([
    { unit_key: "domestic", artifacts: 13, declared: 13 },
    { unit_key: "foreign", artifacts: 13, declared: 13 },
  ]);
  expect(registered.datasets).toEqual(["domestic-trade-records", "foreign-trade-records"]);
  expect(registered.artifactRanges).toHaveLength(26);
  for (const artifact of artifacts)
    expect(registered.artifactRanges).toContainEqual({
      artifact_key: artifact.artifactKey ?? `${artifact.dataset}.json`,
      start_value: artifact.window!.from,
      end_value: artifact.window!.to,
    });
  // Equal empty response bodies share content-addressed bytes, while each
  // separate requested window remains its own registered evidence capture.
  expect(new Set(plan.artifacts.map((artifact) => artifact.sha256)).size).toBe(2);
});

test("SBI execution IDs remain the same when the retained windows move on the next day", async () => {
  const body = JSON.parse(
    readFileSync(`${FIXTURES_ROOT}sbi-parser-boundaries/foreign-trade-records.json`, "utf8"),
  );
  const record = body.pages[0].listTradeRecords.tradeRecords[0];
  const parse = async (to: string) => {
    const artifacts = await collectHistoryArtifacts({
      dataset: "foreign-trade-records",
      range: { from: "2024-08-20", to },
      collect: async (window) => ({
        pages: [
          {
            checkJrNisaOpen: { opened: false },
            listTradeRecords: {
              page: { hasNextPage: false },
              tradeRecords:
                record.tradeDate >= window.from && record.tradeDate <= window.to
                  ? [record, structuredClone(record)]
                  : [],
            },
          },
        ],
      }),
    });
    return artifacts.flatMap((artifact) =>
      sbiForeignTradeRecords
        .parse(new TextEncoder().encode(JSON.stringify(artifact.body)), {
          id: 1,
          sourceId: "sbi-securities",
          dataset: artifact.dataset,
          runStatus: "success",
          runFailureCount: 0,
          url: null,
          mime: "application/json",
          fetchedAt: "2099-01-01T00:00:00Z",
          sha256: "0".repeat(64),
        })
        .observations.map((observation) =>
          observation.kind === "transaction" ? observation.externalId : undefined,
        ),
    );
  };
  const before = await parse("2026-08-20");
  const after = await parse("2026-08-21");
  expect(before).toHaveLength(2);
  expect(new Set(before).size).toBe(2);
  expect(after).toEqual(before);
});

test("sbi-shinsei: redacted captures, the normalized view and the run manifest register", async () => {
  const provider = JSON.stringify({ header: { adapterResultCode: "0" }, responseParam: {} });
  const plan = await sbiShinseiRunPlan({
    manifest: {
      schemaVersion: "sbi-shinsei-worker-poc-v1",
      source: "sbi-shinsei",
      runId: RUN_ID,
      startedAt: STARTED_AT,
      completedAt: COMPLETED_AT,
      status: "success",
      liveReadsEnabled: true,
      artifacts: [],
      failures: [],
    },
    artifacts: [
      {
        dataset: "top-accounts-balance-and-activity",
        filename: "raw-top-accounts-balance-and-activity.json",
        mediaType: "application/json",
        body: provider,
      },
      {
        dataset: "normalized",
        filename: "normalized.json",
        mediaType: "application/json",
        body: '{"synthetic":"normalized"}',
      },
    ],
    identity: { attemptId: "attempt-0000" },
  });
  const registered = await registerPlan(plan, 3);
  expect(registered.roles).toEqual([
    "collector_derived/transformed/linked",
    "collector_manifest/generated/not_applicable",
    "sanitized_provider_capture/transformed/source_not_retained_for_security",
  ]);
});

test("sbi-vc-trade: the run manifest belongs to the run and the account unit seals", async () => {
  const captures = ["assets", "trade-history-page-0001"].map((dataset) => ({
    dataset,
    body: JSON.stringify({ meta: {}, data: { synthetic: dataset } }),
  }));
  const manifest: SbiVcTradeManifest = {
    schemaVersion: "sbi-vc-trade-worker-v1",
    source: "sbi-vc-trade",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    artifacts: captures.map((capture) => ({
      dataset: capture.dataset,
      key: `raw/sbi-vc-trade/${capture.dataset}.json`,
      sha256: "a".repeat(64),
      bytes: capture.body.length,
    })),
    failures: [],
  };
  const plan = await sbiVcTradeRunPlan({
    manifest,
    manifestJson: JSON.stringify(manifest),
    captures,
    identity: { attemptId: "attempt-0000" },
  });
  const registered = await registerPlan(plan, 3);
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 2, declared: 2 }]);
});

// Runs before the successful case below, which then records the status
// GLOBAL PASS registers as for the last test.
test("prestia-globalpass: a run with a sanitizer code and an unwalked page registers partial with the code", async () => {
  // One month refused by the sanitizer (its closed code), one month stored
  // whose second page was not captured (ADR 0026's amendments of 2026-09-27
  // and 2026-10-04). The
  // manifest's sanitization entry carries the optional `expectationCode`
  // (ADR 0026's 2026-09-28 amendment), which the Processor does not read; the
  // run's first code becomes the unit's safe failure code.
  const html = "<!doctype html><html><body>synthetic</body></html>";
  const months = ["2099-01", "2098-12"];
  const manifest: GlobalPassManifest = {
    schemaVersion: GLOBALPASS_SCHEMA_VERSION,
    source: "prestia-globalpass",
    runId: RUN_ID,
    mode: "daily",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "partial",
    availableMonths: months,
    selectedMonths: months,
    captureComplete: false,
    paginationStatus: GLOBALPASS_PAGINATION_STATUS,
    artifacts: [
      {
        dataset: GLOBALPASS_DATASET,
        month: "2098-12",
        page: 1,
        key: "raw/prestia-globalpass/activity-2098-12.html",
        mediaType: GLOBALPASS_MEDIA_TYPE,
        bytes: html.length,
        sha256: "a".repeat(64),
      },
    ],
    failures: [
      {
        operation: "sanitization",
        errorType: "GlobalPassSanitizerError",
        errorCode: "globalpass_html_shape_unreviewed",
        artifactKey: "activity-2099-01.html",
        expectationCode: "variant_unmatched",
      },
      {
        operation: "pagination",
        errorType: "PaginationError",
        errorCode: "activity_pages_unwalked",
        artifactKey: "activity-2098-12.html",
      },
    ],
  };
  const plan = await globalPassRunPlan({
    manifest,
    manifestJson: JSON.stringify(manifest),
    captures: [{ month: "2098-12", page: 1, sanitizedHtml: html }],
    identity: { attemptId: "attempt-0000" },
  });
  expect(plan.run.safeErrorCode).toBe("globalpass_html_shape_unreviewed");
  const registered = await registerPlan(plan, 2);
  expect(registered.runStatus).toBe("partial");
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 1, declared: 1 }]);
  expect(registered.unitFailureCodes).toEqual(["globalpass_html_shape_unreviewed"]);
});

test("prestia-globalpass: complete months and a failed logout register success and parse-eligible pages", async () => {
  // Every selected month proven whole (ADR 0026's amendment of 2026-10-04):
  // the first month's two pages, page 2 under its page-qualified key, and an
  // empty second month. The account unit is complete, so the run registers
  // `success` and every page gets the `globalpass-activity` dataset.
  const html = (page: number) => `<!doctype html><html><body>synthetic page ${page}</body></html>`;
  const months = ["2099-01", "2098-12"];
  const pages = [
    { month: "2099-01", page: 1, key: "activity-2099-01.html" },
    { month: "2099-01", page: 2, key: "activity-2099-01-p2.html" },
    { month: "2098-12", page: 1, key: "activity-2098-12.html" },
  ];
  const manifest: GlobalPassManifest = {
    schemaVersion: GLOBALPASS_SCHEMA_VERSION,
    source: "prestia-globalpass",
    runId: RUN_ID,
    mode: "daily",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    availableMonths: months,
    selectedMonths: months,
    captureComplete: true,
    paginationStatus: GLOBALPASS_PAGINATION_STATUS,
    artifacts: pages.map(({ month, page, key }) => ({
      dataset: GLOBALPASS_DATASET,
      month,
      page,
      key: `raw/prestia-globalpass/${key}`,
      mediaType: GLOBALPASS_MEDIA_TYPE,
      bytes: html(page).length,
      sha256: "a".repeat(64),
    })),
    failures: [],
    logoutFailed: true,
  };
  const plan = await globalPassRunPlan({
    manifest,
    manifestJson: JSON.stringify(manifest),
    captures: pages.map(({ month, page }) => ({ month, page, sanitizedHtml: html(page) })),
    identity: { attemptId: "attempt-0000" },
  });
  expect(plan.run.units[0]?.coverageStatus).toBe("complete");
  const registered = await registerPlan(plan, 4);
  expect(registered.runStatus).toBe("success");
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 3, declared: 3 }]);
  expect(registered.datasets).toEqual([null, "globalpass-activity"]);
});

test("myjcb: the ledger and discovery state their extraction from pages nobody keeps", async () => {
  // Already in the redacted shape `assertRedactedHtml` accepts: no script, no
  // URL-bearing attribute, no unredacted value. (The collector's own
  // `redactedStatementHtml` is not imported: its module does not compile
  // under this workspace's `exactOptionalPropertyTypes`.)
  const page = '<html><body><p>synthetic statement</p><input value="[redacted]"></body></html>';
  const plan = await myJcbRunPlan({
    schemaVersion: "myjcb-worker-poc-v1",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    trigger: "scheduled",
    connections: [
      {
        summary: {
          connectionId: "account-one",
          bootstrapMode: "password",
          status: "success",
          cardCount: 1,
          periodCount: 1,
          artifactCount: 5,
        },
        artifacts: [
          {
            dataset: "credit-menu",
            filename: "credit-menu.html",
            body: page,
            mediaType: "text/html; charset=utf-8",
          },
          {
            dataset: "credit-past-months",
            filename: "credit-past-months.json",
            body: '{"jsonrpc":"2.0"}',
            mediaType: "application/json",
          },
          {
            dataset: "credit-detail",
            filename: "credit-detail-00.html",
            body: page,
            mediaType: "text/html; charset=utf-8",
            statementState: "unconfirmed",
          },
          {
            dataset: "credit-ledger",
            filename: "credit-ledger-00.json",
            body: '{"schemaVersion":1,"detailMonth":0}',
            mediaType: "application/json",
            statementState: "unconfirmed",
          },
          {
            dataset: "discovery",
            filename: "discovery.json",
            body: '{"schemaVersion":1}',
            mediaType: "application/json",
          },
        ],
      },
    ],
    failures: [],
  });
  const registered = await registerPlan(plan, 6);
  expect(registered.roles).toEqual([
    "collector_derived/transformed/source_bytes_not_available",
    "collector_manifest/generated/not_applicable",
    "provider_response/exact/not_applicable",
    "sanitized_provider_capture/transformed/source_not_retained_for_security",
  ]);
  expect(registered.units).toEqual([{ unit_key: "account-one", artifacts: 5, declared: 5 }]);
});

test("v-point: re-encoded API responses state their step, and the summary registers", async () => {
  const response = (name: string) => ({
    dataset: name,
    filename: `${name}.json`,
    mediaType: "application/json",
    body: JSON.stringify({ status: { code: "0000" }, results: {} }),
  });
  const plan = await vPointRunPlan({
    runId: RUN_ID,
    producerVersion: "vpoint-worker-poc-v2",
    attemptId: "attempt-0000",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    artifacts: [
      response("balance-info"),
      response("smfg-point"),
      response("history-page-0001"),
      response("vmoney-history-page-0001"),
      {
        dataset: "collection-summary",
        filename: "collection-summary.json",
        mediaType: "application/json",
        body: '{"synthetic":"summary"}',
      },
    ],
    failureCodes: [],
  });
  const registered = await registerPlan(plan, 5);
  expect(registered.roles).toEqual([
    "collector_derived/transformed/source_bytes_not_available",
    "collector_summary/generated/not_applicable",
  ]);
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 5, declared: 5 }]);
});

// --- Sources the producer fix (ADR 0014) alone stood between -----------------

// The collector stored this form until it stopped receiving mail itself (ADR
// 0115, amendment 2026-12-25). The runs are kept, so they must still register.
test("v-point-pay-email: a stored message and its event still register and seal", async () => {
  const raw = encoder.encode("From: synthetic\r\n\r\nsynthetic body\r\n");
  const normalized = encoder.encode('{"synthetic":"event"}\n');
  const rawSha256 = await sha256Hex(raw);
  const plan: PersistRunPlan = {
    run: {
      source: "v-point-pay-email",
      producer: "collector-v-point-pay-email",
      producerVersion: "vpoint-worker-poc-v2",
      runId: rawSha256,
      attemptId: `message-${rawSha256}`,
      acquisitionSessionRef: `email-${rawSha256}`,
      requestedScope: {
        scopeKind: "unspecified",
        startValue: null,
        endValue: null,
        unitKeys: ["notification"],
      },
      startedAt: STARTED_AT,
      completedAt: STARTED_AT,
      providerOutcome: "success",
      coverageStatus: "complete",
      persistenceComplete: true,
      units: [
        {
          unitKey: "notification",
          unitKind: "message",
          artifactCount: 2,
          coverageStatus: "complete",
        },
      ],
      ranges: [],
      reports: [],
      transformations: [
        {
          transformationId: "normalized-event",
          stepKind: "extracted",
          transformerId: "vpoint-pay-email-parser",
          transformerVersion: "vpoint-pay-email-event-v2",
          inputArtifactKeys: ["notification.eml"],
          outputArtifactKey: "normalized-event.json",
        },
      ],
    },
    artifacts: [
      {
        artifactKey: "notification.eml",
        sha256: rawSha256,
        byteSize: raw.byteLength,
        mediaType: "message/rfc822",
        role: "user_capture",
        unitKey: "notification",
        body: { kind: "bytes", bytes: raw },
      },
      {
        artifactKey: "normalized-event.json",
        sha256: await sha256Hex(normalized),
        byteSize: normalized.byteLength,
        mediaType: "application/json",
        role: "collector_derived",
        unitKey: "notification",
        body: { kind: "bytes", bytes: normalized },
      },
    ],
  };
  expect((await registerPlan(plan, 2)).roles).toEqual([
    "collector_derived/transformed/linked",
    "user_capture/unknown/not_applicable",
  ]);
});

test("v-point-pay-email: a notice Fumi offered registers, seals and is read by the parser", async () => {
  const rawSha256 = "c".repeat(64);
  const receivedAt = "2026-12-23T01:02:03.004Z";
  const prepared = await prepareVPointPayOffer(
    {
      schemaVersion: 1,
      kind: "owner",
      operationId: "a".repeat(64),
      requestSha256: "d".repeat(64),
      attempt: { generation: 1, expiresAt: 1 },
      source: { eventId: "b".repeat(64), rawSha256, receivedAt },
      pluginId: "kogane-vpoint-otp",
      manifestVersion: "1.1.0",
      manifestSha256: "e".repeat(64),
      input: {
        from: "info@prepaid.smbc-card.com",
        subject: "【VポイントPay】ご利用のお知らせ",
        text: "◇利用先：SYNTHETIC SHOP\n◇利用金額：1,200円\n\n＜ご利用後の残高＞\n\n3,400円\n",
        envelope: {
          from: "bounce@prepaid.smbc-card.com",
          to: "synthetic-vpoint-pay@example.invalid",
          receivedAt,
        },
        authenticatedDomain: "prepaid.smbc-card.com",
      },
    },
    "usage",
    "synthetic-vpoint-pay@example.invalid",
  );
  if ("declined" in prepared) throw new Error(prepared.declined);
  const registered = await registerPlan(vPointPayOfferRunPlan(prepared, "vpoint-worker-poc-v2"), 2);
  expect(registered.roles).toEqual([
    "collector_derived/transformed/linked",
    "collector_derived/transformed/source_bytes_not_available",
  ]);
  const parsed = vPointPayNotificationEvent.parse(prepared.normalized, {
    id: 1,
    sourceId: "v-point-pay",
    runStatus: "success",
    runFailureCount: 0,
    dataset: "notification-event",
    artifactKey: "normalized-event.json",
    url: null,
    mime: "application/json",
    fetchedAt: receivedAt,
    sha256: prepared.normalizedSha256,
  });
  expect(parsed.observations).toMatchObject([
    { kind: "transaction", externalId: rawSha256, amountMinor: -1200, asOf: receivedAt },
    { kind: "balance", amountMinor: 3400, asOf: receivedAt },
  ]);
});

test("moneyforward-me: pages and the run manifest register and seal", async () => {
  const page = (dataset: string, filename: string) => ({
    dataset,
    filename,
    mediaType: "text/html; charset=utf-8",
    body: `<html>synthetic ${filename}</html>`,
  });
  const plan = await moneyForwardRunPlan({
    schemaVersion: "moneyforward-worker-poc-v1",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    accountDetailCount: 1,
    monthlyFragmentCount: 1,
    artifacts: [
      page("accounts-index", "accounts.html"),
      page("account-detail", "account-detail-01.html"),
      page("monthly-transactions", "account-01-month-2099-01.html"),
    ],
    failures: [],
  });
  await registerPlan(plan, 4);
});

test("moneyforward-me: the account unit is the v2 identity, with no secret, and seals (ADR 0027, ADR 0029)", async () => {
  const page = (dataset: string, filename: string, body: string) => ({
    dataset,
    filename,
    mediaType: "text/html; charset=utf-8",
    body,
  });
  const plan = await moneyForwardRunPlan({
    schemaVersion: "moneyforward-worker-poc-v1",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    accountDetailCount: 1,
    monthlyFragmentCount: 1,
    artifacts: [
      page("accounts-index", "accounts.html", `<a href="/accounts/show/synthetic-a">x</a>`),
      page(
        "account-detail",
        "account-detail-01.html",
        `<input name="account[id_hash]" value="synthetic-a"><input name="service[id]" value="synthetic-s">`,
      ),
      page("monthly-transactions", "account-01-month-2099-01.html", "<div>synthetic</div>"),
    ],
    failures: [],
  });
  const registered = await registerPlan(plan, 4);
  expect(registered.units).toHaveLength(1);
  expect(registered.units[0]!.unit_key).toMatch(/^moneyforward-account-v2-[0-9a-f]{64}$/u);
  expect(registered.units[0]!.artifacts).toBe(2);
  expect(registered.runStatus).toBe("success");
});

test("moneyforward-me: an account without a ledger registers beside one with months (ADR 0027 amendment 2026-12-24)", async () => {
  const page = (dataset: string, filename: string, body: string) => ({
    dataset,
    filename,
    mediaType: "text/html; charset=utf-8",
    body,
  });
  const plan = await moneyForwardRunPlan({
    schemaVersion: "moneyforward-worker-poc-v1",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    accountDetailCount: 2,
    monthlyFragmentCount: 1,
    artifacts: [
      page(
        "accounts-index",
        "accounts.html",
        `<a href="/accounts/show/synthetic-a">x</a><a href="/accounts/show/synthetic-b">x</a>`,
      ),
      page(
        "account-detail",
        "account-detail-01.html",
        `<input name="account[id_hash]" value="synthetic-a"><input name="service[id]" value="synthetic-s">`,
      ),
      page("monthly-transactions", "account-01-month-2099-01.html", "<div>synthetic</div>"),
      page(
        "account-detail",
        "account-detail-02.html",
        `<html><body><section class="accounts-form">synthetic</section></body></html>`,
      ),
      {
        dataset: "asset-history",
        filename: "account-02-asset-history.js",
        mediaType: "text/javascript; charset=utf-8",
        body: "var categoriesData = ['2099-01-01']",
      },
      {
        dataset: "link-list",
        filename: "link-list.json",
        mediaType: "application/json",
        body: `{"account_list":[]}`,
      },
    ],
    failures: [],
  });
  const registered = await registerPlan(plan, 7);
  expect(registered.runStatus).toBe("success");
  // The asset history counts in its account's unit, the list of links in none.
  expect(registered.units.map((unit) => unit.artifacts).sort()).toEqual([2, 2]);
  for (const unit of registered.units)
    expect(unit.unit_key).toMatch(/^moneyforward-account-v2-[0-9a-f]{64}$/u);
});

test("moneyforward-me: sparse captured months register as separate sealed CORE ranges (#452)", async () => {
  const page = (dataset: string, filename: string, body: string) => ({
    dataset,
    filename,
    mediaType: "text/html; charset=utf-8",
    body,
  });
  const plan = await moneyForwardRunPlan({
    schemaVersion: "moneyforward-worker-poc-v1",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "partial",
    accountDetailCount: 1,
    monthlyFragmentCount: 2,
    artifacts: [
      page("accounts-index", "accounts.html", `<a href="/accounts/show/synthetic-a">x</a>`),
      page(
        "account-detail",
        "account-detail-01.html",
        `<input name="account[id_hash]" value="synthetic-a"><input name="service[id]" value="synthetic-s">`,
      ),
      page("monthly-transactions", "account-01-month-2099-01.html", "<div>synthetic January</div>"),
      page("monthly-transactions", "account-01-month-2099-03.html", "<div>synthetic March</div>"),
    ],
    failures: [{ operation: "collect", errorType: "Synthetic", message: "collector_partial" }],
  });
  const h = harness();
  try {
    expect((await persistRun(h.bucket, plan)).outcome).toBe("persisted");
    const result = await registerCollectionRun(h.env, { source: "moneyforward-me", runId: RUN_ID });
    expect(result).toMatchObject({ outcome: "registered", artifacts: 5 });
    if (result.outcome !== "registered") throw new Error("unreachable");
    expect(
      h.db
        .query(
          `SELECT range_kind, precision, basis, start_value, end_value
             FROM fetch_run_ranges WHERE fetch_run_id=? ORDER BY range_key`,
        )
        .all(result.fetchRunId),
    ).toEqual([
      {
        range_kind: "declared_coverage",
        precision: "month",
        basis: "manifest",
        start_value: "2099-01",
        end_value: "2099-01",
      },
      {
        range_kind: "declared_coverage",
        precision: "month",
        basis: "manifest",
        start_value: "2099-03",
        end_value: "2099-03",
      },
    ]);
    expect(
      h.db
        .query("SELECT count(*) AS n FROM fetch_run_seals WHERE fetch_run_id=?")
        .get(result.fetchRunId),
    ).toEqual({ n: 1 });
  } finally {
    h.db.close();
  }
});

// Runs before the successful case below, which then records the status Sony
// registers as for the last test.
test("sony-bank: a core run that stopped at WALLET registers partial and nothing in it is parsed (ADR 0099 amendment 2026-11-18)", async () => {
  const plan = await sonyBankRunPlan({
    schemaVersion: "sony-bank-worker-poc-v3",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "partial",
    window: { from: null, to: "2099-01-01" },
    transactionCount: 1,
    artifacts: [
      {
        dataset: "gross-balance",
        filename: "gross-balance.json",
        mediaType: "application/json",
        body: '{"synthetic":"balance"}',
      },
      {
        dataset: "yen-history-csv",
        filename: "yen-history.csv",
        mediaType: "text/csv",
        body: "synthetic,csv\n",
      },
      {
        dataset: "yen-history-csv",
        filename: "monthly-yen-history.csv",
        mediaType: "text/csv",
        body: "synthetic,monthly\n",
      },
    ],
    failures: [
      {
        operation: "wallet",
        errorType: "SonyBankError",
        message: "collector_request_failed",
        diagnostics: { stage: "wallet-gateway", reason: "http_error" },
      },
    ],
    coreSteps: {
      completed: ["login", "gross-balance", "monthly-history", "retained-history"],
      failed: "wallet",
      notAttempted: [],
    },
  });
  expect(plan.run).toMatchObject({
    providerOutcome: "partial",
    coverageStatus: "partial",
    safeErrorCode: "core_wallet_failed",
    requestedScope: { scopeKind: "full_snapshot", startValue: null, endValue: "2099-01-01" },
  });
  const registered = await registerPlan(plan, 4);
  expect(registered.runStatus).toBe("partial");
  expect(registered.unitFailureCodes).toEqual(["core_wallet_failed"]);
  // The retained CSV and the balance carry their datasets, the month-window
  // file none (ADR 0099), and the run-scoped parse gate admits none of them:
  // a partial core run is evidence only.
  expect(registered.datasets).toEqual([null, "gross-balance", "yen-history-csv"]);
  expect(registered.parseEligible).toBe(0);
});

test("sony-bank: responses, exports, redacted statements and the summary register and seal", async () => {
  const plan = await sonyBankRunPlan({
    schemaVersion: "sony-bank-worker-poc-v2",
    runId: RUN_ID,
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    status: "success",
    window: { from: "2098-12-01", to: "2099-01-01" },
    transactionCount: 0,
    artifacts: [
      {
        dataset: "gross-balance",
        filename: "gross-balance.json",
        mediaType: "application/json",
        body: '{"synthetic":"balance"}',
      },
      {
        dataset: "yen-history-csv",
        filename: "yen-history.csv",
        mediaType: "text/csv",
        body: "synthetic,csv\n",
      },
      {
        dataset: "wallet-history-209901",
        filename: "wallet-history-2099-01.html",
        mediaType: "text/html; charset=UTF-8",
        body: "<html><body>synthetic</body></html>",
      },
      {
        dataset: "collection-summary",
        filename: "collection-summary.json",
        mediaType: "application/json",
        body: '{"synthetic":"summary"}',
      },
    ],
    failures: [],
  });
  const registered = await registerPlan(plan, 5);
  expect(registered.units).toEqual([{ unit_key: "account", artifacts: 4, declared: 4 }]);
  // The same gate admits a successful run's balance, CSV and statement.
  expect(registered.parseEligible).toBe(3);
});

/**
 * A synthetic Vpass card run with one month of `rows` rows whose summary states
 * `allCnt`, as the JSON string the live site sends (2026-09-27, types only).
 */
function vpassPlan(rows: number, allCnt: number) {
  const envelope = (content: Record<string, unknown>) =>
    JSON.stringify({ header: { resultCode: 0 }, body: { content } });
  return vpassCardRunPlan({
    sessionRunId: "2099-01-01T00-00-00-000Z",
    cardLabel: "card-001",
    startedAt: STARTED_AT,
    completedAt: COMPLETED_AT,
    cardListRawJson: envelope({
      DropdownListInitDisplayServiceBean: {
        multiCardInfoList: [{ name: "SYNTHETIC", value: "synthetic-key" }],
      },
    }),
    selectCardRawJson: envelope({ MultiCardUpdateBean: {} }),
    webMeisaiTopRawJson: envelope({ WebMeisaiTopDisplayServiceBean: {} }),
    months: {
      "209901": {
        pages: [
          {
            kind: "top",
            index: 0,
            rawJson: envelope({
              WebMeisaiTopDisplayServiceBean: {
                meisaiList: Array.from({ length: rows }, () => ({ data: [] })),
                webMeisaiTopK3Vo: { allCnt: String(allCnt) },
              },
            }),
          },
        ],
        transactionCount: rows,
      },
    },
  });
}

// Runs before the successful case below, which then records the status Vpass
// registers as for the last test.
test("vpass: a month short of its stated total makes the card unit and the run partial (ADR 0026)", async () => {
  const plan = await vpassPlan(1, 2);
  expect(plan.run.units[0]?.coverageStatus).toBe("partial");
  const registered = await registerPlan(plan, 5);
  expect(registered.runStatus).toBe("partial");
});

test("vpass: one card's sanitized envelopes and the run manifest register and seal", async () => {
  // Every month's captured rows equal its stated total, so the card unit is
  // complete (ADR 0023 option 8, ADR 0026).
  const plan = await vpassPlan(1, 1);
  const registered = await registerPlan(plan, 5);
  expect(registered.runStatus).toBe("success");
  expect(registered.roles).toEqual([
    "collector_manifest/generated/not_applicable",
    "sanitized_provider_capture/transformed/source_not_retained_for_security",
  ]);
  expect(registered.units).toEqual([{ unit_key: "card-001", artifacts: 4, declared: 4 }]);
  // Since ADR 0083 (`terminal-registration-v3`) the statement page carries
  // `statement-page`; the card list, selection, discovery and manifest none.
  expect(registered.datasets).toEqual([null, "statement-page"]);
});

test("ADR 0026: a successful plan's units state what the parse gate reads", () => {
  // `observation_fetch_runs.status` is `success` only when every unit's
  // terminal report is `success`, which registration derives from the unit
  // coverage `complete`. Neither the run scope nor `unit-independent-v1`
  // admits a `partial` run, so a source listed `partial` here is never parsed
  // from its successful runs. GLOBAL PASS is `success` here because its
  // collector walks every page of a month and the fixture's months are
  // proven whole; a month that is not makes the run `partial` (the case
  // above; ADR 0026's amendment of 2026-10-04). Vpass is `success` here because
  // the fixture's month meets its stated total; a month that does not is
  // `partial` (the case above; ADR 0026, ADR 0023).
  expect(Object.fromEntries([...registeredStatus].sort(([a], [b]) => a.localeCompare(b)))).toEqual({
    "mizuho-bank": "success",
    "mobile-suica": "success",
    "moneyforward-me": "success",
    myjcb: "success",
    "prestia-globalpass": "success",
    "sbi-securities": "success",
    "sbi-shinsei": "success",
    "sbi-vc-trade": "success",
    "smbc-direct": "success",
    "sony-bank": "success",
    "st-george": "success",
    "v-point": "success",
    "v-point-pay-email": "success",
    vpass: "success",
  });
});
