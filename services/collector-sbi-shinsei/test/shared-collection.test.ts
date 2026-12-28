import { FakeContainer } from "../../../packages/collection/test/fake-container";
import { foreignHoldings, NO_CONTRACT, yenHoldings } from "./holdings-fixture";
import { emptyReportHandoff, inventoryDatabase } from "./monthly-report-fixtures";
// U09 (G1-01, G1-02, G1-08, G1-09, G1-15, G3-07, G3-08, G3-11): the shared
// DATA-bucket write path of the SBI Shinsei collector.
//
// Synthetic data only: the fixtures are the same synthetic CORE responses the
// existing suites use, with a synthetic rotating CSRF token added so the test
// can prove the sanitizer removes it before anything reaches DATA.
import { describe, expect, mock, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { loginBindings } from "../../../packages/collection/test/login-fixture";
import {
  objectKey,
  parseTerminalKey,
  readTerminal,
  terminalKey,
} from "../../../packages/collection/src/index";
import {
  buildSharedRunPlan,
  persistSharedRun,
  sanitizeProviderCapture,
  sharedManifestBytes,
  sharedOutcome,
  waitingForHuman,
} from "../src/shared-collection";
import type { CollectionFailure, CollectionManifest } from "../src/types";

const SYNTHETIC = "synthetic-secret";
const RUN_ID = "00000000-0000-4000-8000-000000000000";
const PLACEHOLDER_NAMES = {
  customerName: "PLACEHOLDER HOLDER",
  customerNameKanji: "見本　名前",
  customerNameKana: "ミホン　ナマエ",
};
const IDENTITY = { attemptId: "attempt-0000" };

function manifestOf(overrides: Partial<CollectionManifest> = {}): CollectionManifest {
  return {
    schemaVersion: "sbi-shinsei-worker-poc-v1",
    source: "sbi-shinsei",
    runId: RUN_ID,
    startedAt: "2026-08-31T21:00:00.000Z",
    completedAt: "2026-08-31T21:01:00.000Z",
    status: "success",
    liveReadsEnabled: true,
    artifacts: [],
    failures: [],
    ...overrides,
  };
}

const PROVIDER_BODY = JSON.stringify({
  header: { adapterResultCode: "0", newToken: "synthetic-next-csrf-token" },
  responseParam: { totalCreditBalance: "300000" },
});

describe("G3-07/G3-08 sanitization before DATA", () => {
  test("the rotating CSRF token never reaches a stored artifact", () => {
    const bytes = sanitizeProviderCapture(PROVIDER_BODY);
    const text = new TextDecoder().decode(bytes);
    expect(text).not.toContain("newToken");
    expect(text).not.toContain("synthetic-next-csrf-token");
    expect(JSON.parse(text)).toEqual({
      header: { adapterResultCode: "0" },
      responseParam: { totalCreditBalance: "300000" },
    });
  });

  test("the stored collector manifest keeps only allowlisted failure codes", () => {
    const failure: CollectionFailure = {
      operation: "collect",
      errorType: "BrowserCollectionError",
      message: "collector_request_failed",
      diagnostics: { stage: "login-rejected", authenticationAttempted: true },
    };
    const text = new TextDecoder().decode(sharedManifestBytes(manifestOf({ failures: [failure] })));
    expect(JSON.parse(text).failures).toEqual([
      {
        operation: "collect",
        errorType: "BrowserCollectionError",
        message: "collector_request_failed",
      },
    ]);
    expect(text).not.toContain("diagnostics");
    expect(text).not.toContain("login-rejected");
  });
});

describe("G1-08/G1-09/G3-11 run outcome", () => {
  test("a partial run stays partial and carries a safe code", () => {
    expect(
      sharedOutcome(
        manifestOf({
          status: "partial",
          failures: [
            { operation: "read:exchange-rate", errorType: "ResponseSchemaError", message: "x" },
          ],
        }),
      ),
    ).toEqual({
      providerOutcome: "partial",
      coverageStatus: "partial",
      safeErrorCode: "provider_response_invalid",
    });
  });

  test("a failed run never claims coverage", () => {
    expect(sharedOutcome(manifestOf({ status: "failed" }))).toEqual({
      providerOutcome: "failed",
      coverageStatus: "unknown",
      safeErrorCode: "collector_run_incomplete",
    });
  });

  test("a login the collector may not retry ends as failed and waiting for a human", () => {
    const failures: CollectionFailure[] = [
      {
        operation: "collect",
        errorType: "BrowserCollectionError",
        message: "collector_request_failed",
        diagnostics: { stage: "login-rejected", authenticationAttempted: true },
      },
    ];
    expect(waitingForHuman(failures)).toBe(true);
    expect(sharedOutcome(manifestOf({ status: "failed", failures }))).toEqual({
      providerOutcome: "failed",
      coverageStatus: "unknown",
      safeErrorCode: "human_required_credentials",
    });
  });
});

describe("G1-01/G1-02 persisting a run", () => {
  const input = {
    manifest: manifestOf({
      artifacts: [
        {
          dataset: "top-accounts-balance-and-activity",
          key: `raw/sbi-shinsei/2026/08/31/${RUN_ID}/raw-top-accounts-balance-and-activity.json`,
          mediaType: "application/json",
          sha256: "a".repeat(64),
          bytes: 10,
        },
      ],
    }),
    artifacts: [
      {
        dataset: "top-accounts-balance-and-activity",
        filename: "raw-top-accounts-balance-and-activity.json",
        mediaType: "application/json",
        body: PROVIDER_BODY,
      },
    ],
    identity: IDENTITY,
  };

  test("writes every object, then the terminal last, and states the same digests", async () => {
    const bucket = new FakeR2Bucket();
    const summary = await persistSharedRun(bucket, input);
    expect(summary.outcome).toBe("persisted");
    expect(summary.waitingForHuman).toBe(false);
    expect(bucket.putKeys.at(-1)).toBe(summary.terminalKey);
    expect(parseTerminalKey(summary.terminalKey)).toEqual({ source: "sbi-shinsei", runId: RUN_ID });

    const read = await readTerminal(bucket, "sbi-shinsei", RUN_ID);
    expect(read.outcome).toBe("found");
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest.providerOutcome).toBe("success");
    expect(read.manifest.artifacts.map((entry) => entry.artifactKey).sort()).toEqual([
      "manifest.json",
      "raw-top-accounts-balance-and-activity.json",
    ]);
    // The run manifest is the collector's own record, not a derivation of
    // provider bytes: `collector_derived` with no step is refused at
    // registration (`artifact_lineage_unstated`, ADR 0021).
    expect(
      read.manifest.artifacts.find((entry) => entry.artifactKey === "manifest.json")?.role,
    ).toBe("collector_manifest");
    for (const artifact of read.manifest.artifacts) {
      const stored = await bucket.get(artifact.storageRef.key);
      expect(stored?.size).toBe(artifact.byteSize);
    }
  });

  test("nothing stored in DATA carries session or credential material", async () => {
    const bucket = new FakeR2Bucket();
    await persistSharedRun(bucket, input);
    const everything = [...bucket.entries.values()]
      .map((entry) => new TextDecoder().decode(entry.bytes))
      .join("\n");
    for (const forbidden of [
      "newToken",
      "synthetic-next-csrf-token",
      "cookie",
      "Cookie",
      "sessionId",
      "authorization",
      "csrf",
      "password",
      "relayToken",
    ]) {
      expect(everything).not.toContain(forbidden);
    }
  });

  test("a failed object put leaves no terminal", async () => {
    const plan = await buildSharedRunPlan(input);
    const objectKey = plan.artifacts[0]!.sha256;
    const bucket = new FakeR2Bucket({
      failPut: new Set([`objects/${objectKey.slice(0, 2)}/${objectKey}`]),
    });
    const summary = await persistSharedRun(bucket, input);
    expect(summary.outcome).toBe("incomplete");
    expect(await bucket.head(summary.terminalKey)).toBeNull();
  });

  test("a capture that is not JSON is refused before anything is written", async () => {
    const bucket = new FakeR2Bucket();
    await expect(
      persistSharedRun(bucket, {
        ...input,
        artifacts: [{ ...input.artifacts[0]!, body: "not-json" }],
      }),
    ).rejects.toThrow("shared_artifact_json_invalid");
    // The plan fails while the manifest entries are still being written, so
    // no object, no collector manifest and no terminal reach DATA.
    expect(bucket.putKeys).toEqual([]);
    expect(await bucket.head(terminalKey("sbi-shinsei", RUN_ID))).toBeNull();
  });

  test("a failed run with nothing collected still writes a failed terminal", async () => {
    const bucket = new FakeR2Bucket();
    const summary = await persistSharedRun(bucket, {
      manifest: manifestOf({
        status: "failed",
        failures: [
          {
            operation: "collect",
            errorType: "BrowserCollectionError",
            message: "collector_request_failed",
            diagnostics: { stage: "container-start" },
          },
        ],
      }),
      artifacts: [],
      identity: IDENTITY,
    });
    expect(summary.outcome).toBe("persisted");
    const read = await readTerminal(bucket, "sbi-shinsei", RUN_ID);
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest.providerOutcome).toBe("failed");
    expect(read.manifest.coverageStatus).toBe("unknown");
    // Only the collector manifest: a failure is not an observation of zero.
    expect(read.manifest.artifacts.map((entry) => entry.artifactKey)).toEqual(["manifest.json"]);
  });

  test("re-persisting the same run is a no-op, not a second run", async () => {
    const bucket = new FakeR2Bucket();
    const first = await persistSharedRun(bucket, input);
    const putCount = bucket.putKeys.length;
    const second = await persistSharedRun(bucket, input);
    expect(second.outcome).toBe("already_persisted");
    expect(second.terminalDigest).toBe(first.terminalDigest);
    expect(bucket.putKeys.length).toBe(putCount);
  });
});

// The end-to-end path: the Worker decides, the container is mocked away.
let handoff = "";
mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  // The container that collected before only stands aside.
  getContainer: () => ({ standAside: async () => undefined }),
}));
const container = {
  beginRun: async () => {},
  fetch: async () => new Response(handoff, { status: 200 }),
  endRun: async () => ({ destroyed: true }),
};
const { runCollection } = await import("../src/worker");

async function trigger(target: string | undefined) {
  const fixtures = (await Bun.file(`${import.meta.dir}/fixtures/core-responses.json`).json()) as {
    topBalances: { header: Record<string, unknown> };
    balanceSummary: unknown;
    exchangeRate: unknown;
    yenDeposit: unknown;
  };
  // A rotating CSRF token as the provider really returns it.
  fixtures.topBalances.header.newToken = "synthetic-next-csrf-token";
  // Made-up placeholder names in the holder-name fields (ADR 0029, amendment 2).
  Object.assign(
    (
      (fixtures.balanceSummary as { responseParam: Record<string, { responseParam: object }> })
        .responseParam.summary as { responseParam: object }
    ).responseParam,
    PLACEHOLDER_NAMES,
  );
  handoff = JSON.stringify({
    ok: true,
    responses: {
      topBalances: JSON.stringify(fixtures.topBalances),
      balanceSummary: JSON.stringify(fixtures.balanceSummary),
      exchangeRate: JSON.stringify(fixtures.exchangeRate),
      yenDeposit: JSON.stringify(fixtures.yenDeposit),
    },
    termDeposits: {
      yen: JSON.stringify(yenHoldings({ ...NO_CONTRACT, tdDetails: [{ synthetic: "1" }] })),
      foreign: JSON.stringify(foreignHoldings(NO_CONTRACT)),
    },
  });
  const data = new FakeR2Bucket();
  const importerCalls: string[] = [];
  const staged: string[] = [];
  const logged: unknown[][] = [];
  const spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args)),
    spyOn(console, "warn").mockImplementation((...args: unknown[]) => void logged.push(args)),
    spyOn(console, "log").mockImplementation((...args: unknown[]) => void logged.push(args)),
  ];
  try {
    handoff = emptyReportHandoff(handoff);
    const response = await runCollection({
      SCHEDULE_DB: inventoryDatabase,
      ...loginBindings({ username: "0120345678", password: SYNTHETIC }),
      RELAY_TOKEN: "synthetic-relay",
      RELAY_PUBLIC_URL: "wss://worker.invalid/tcp",
      COLLECTOR_SCHEMA_VERSION: "sbi-shinsei-worker-poc-v1",
      ...(target === undefined ? {} : { COLLECTION_TARGET: target }),
      COLLECTOR_CONTAINER: {},
      COLLECTOR: { getByName: () => container },
      DATA: data,
      SNAPSHOTS: {
        put: async (key: string, value: string | Uint8Array, options: R2PutOptions) => {
          const body = typeof value === "string" ? new TextEncoder().encode(value) : value;
          staged.push(key);
          return {
            key,
            size: body.byteLength,
            checksums: { sha256: (options.sha256 as Uint8Array).slice().buffer },
          };
        },
      },
      RAW_EVIDENCE_IMPORTER: {
        fetch: async (request: Request) => {
          const body = (await request.json()) as { manifestKey: string };
          importerCalls.push(body.manifestKey);
          return Response.json({
            source: "sbi-shinsei",
            manifestKey: body.manifestKey,
            sealed: true,
          });
        },
      },
    } as unknown as Env);
    return {
      response,
      result: response as { runId: string; status: string; manifestKey: string },
      data,
      importerCalls,
      staged,
      logged,
    };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

describe("G1-15 the collector writes the run where COLLECTION_TARGET says", () => {
  test("an unset retired target variable still writes only to DATA", async () => {
    const { response, result, data, importerCalls, staged } = await trigger(undefined);
    expect(response.status).not.toBe("failed");
    expect(result.status).toBe("success");
    expect(importerCalls).toEqual([]);
    expect(staged).toEqual([]);
    expect(data.putKeys.length).toBeGreaterThan(0);
  });

  test("shared mode writes one copy: DATA only, no staging, no central upload", async () => {
    const { response, result, data, importerCalls, staged } = await trigger("shared");
    expect(response.status).not.toBe("failed");
    expect(result.status).toBe("success");
    expect(importerCalls).toEqual([]);
    // Plan 00: the original is stored once. Nothing structural depends on a
    // staging object for this source, so shared mode never writes one.
    expect(staged).toEqual([]);
    const read = await readTerminal(data, "sbi-shinsei", result.runId);
    expect(read.outcome).toBe("found");
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest.providerOutcome).toBe("success");
    // The usage checks' answers (ADR 0152), and nothing of the lists they read.
    expect(read.manifest.reports).toEqual([
      {
        reportRef: "usage-check.foreign-term-deposit",
        reportKind: "usage-check",
        scope: "run",
        outcome: "success",
      },
      {
        reportRef: "usage-check.yen-term-deposit",
        reportKind: "usage-check",
        scope: "run",
        outcome: "partial",
      },
    ]);
    expect(read.manifest.attemptId.startsWith("attempt-")).toBe(true);
    expect(data.putKeys.at(-1)).toBe(terminalKey("sbi-shinsei", result.runId));
    // The manifest key the caller sees is the collector manifest's own
    // content-addressed object in DATA.
    const manifestArtifact = read.manifest.artifacts.find(
      (entry) => entry.artifactKey === "manifest.json",
    );
    expect(manifestArtifact?.storageRef.key).toBe(result.manifestKey);
    expect(result.manifestKey.startsWith("objects/")).toBe(true);
    // Every dataset the container returned is in the terminal even though no
    // staging put happened for it.
    expect(read.manifest.artifacts.map((entry) => entry.artifactKey).sort()).toEqual([
      "manifest.json",
      "normalized.json",
      "raw-balance-summary-and-stage.json",
      "raw-exchange-rate.json",
      "raw-top-accounts-balance-and-activity.json",
      "raw-yen-deposit-account.json",
    ]);
    const everything = [...data.entries.values()]
      .map((entry) => new TextDecoder().decode(entry.bytes))
      .join("\n");
    expect(everything).not.toContain("synthetic-next-csrf-token");
    expect(everything).not.toContain("newToken");
    expect(everything).not.toContain(SYNTHETIC);
  });

  test("the collector manifest describes the bytes DATA holds, not the bytes before sanitization", async () => {
    const { result, data } = await trigger("shared");
    expect(result.status).toBe("success");
    const read = await readTerminal(data, "sbi-shinsei", result.runId);
    if (read.outcome !== "found") throw new Error("terminal missing");
    const manifestRef = read.manifest.artifacts.find(
      (entry) => entry.artifactKey === "manifest.json",
    )!.storageRef.key;
    const manifest = JSON.parse(new TextDecoder().decode(data.entries.get(manifestRef)!.bytes)) as {
      artifacts: { dataset: string; key: string; sha256: string; bytes: number }[];
    };
    const planned = read.manifest.artifacts.filter(
      (entry) => entry.artifactKey !== "manifest.json",
    );
    expect(manifest.artifacts).toHaveLength(planned.length);
    for (const entry of manifest.artifacts) {
      // The digest and size are those of bytes DATA holds: the object at that
      // digest exists and has that size. Before the fix the token-stripped
      // capture was described by the digest of the bytes before stripping,
      // which were never stored.
      const stored = data.entries.get(objectKey(entry.sha256));
      expect(stored).toBeDefined();
      expect(stored!.bytes.byteLength).toBe(entry.bytes);
      // The entry names that content-addressed object, as the terminal does.
      expect(entry.key).toBe(objectKey(entry.sha256));
      const terminalEntry = planned.find((candidate) => candidate.sha256 === entry.sha256);
      expect(terminalEntry?.storageRef.key).toBe(entry.key);
      expect(terminalEntry?.byteSize).toBe(entry.bytes);
    }
    // The capture whose token was stripped is the one whose bytes changed.
    const top = manifest.artifacts.find(
      (entry) => entry.dataset === "top-accounts-balance-and-activity",
    )!;
    expect(new TextDecoder().decode(data.entries.get(top.key)!.bytes)).not.toContain("newToken");
  });

  test("ADR 0029 amendment 2: DATA keeps the names as sent, the manifest no name count, logs no name", async () => {
    const { result, data, logged } = await trigger("shared");
    expect(result.status).toBe("success");
    const decoded = [...data.entries.values()].map((entry) =>
      new TextDecoder().decode(entry.bytes),
    );
    for (const name of Object.values(PLACEHOLDER_NAMES)) {
      expect(JSON.stringify(logged)).not.toContain(name);
    }
    const summaries = decoded
      .filter((text) => text.includes('"customerNameKana"'))
      .map((text) => JSON.parse(text) as { responseParam: { summary: { responseParam: object } } });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.responseParam.summary.responseParam).toMatchObject(PLACEHOLDER_NAMES);
    expect(decoded.join("\n")).not.toContain("[redacted:name]");
    const read = await readTerminal(data, "sbi-shinsei", result.runId);
    if (read.outcome !== "found") throw new Error("terminal missing");
    const manifestRef = read.manifest.artifacts.find(
      (entry) => entry.artifactKey === "manifest.json",
    )!.storageRef.key;
    const manifest = JSON.parse(new TextDecoder().decode(data.entries.get(manifestRef)!.bytes)) as {
      artifacts: Record<string, unknown>[];
    };
    expect(manifest.artifacts.map((artifact) => artifact.dataset)).toEqual([
      "top-accounts-balance-and-activity",
      "balance-summary-and-stage",
      "exchange-rate",
      "yen-deposit-account",
      "normalized",
    ]);
    for (const artifact of manifest.artifacts) {
      expect(Object.keys(artifact)).not.toContain("redactedFieldCount");
    }
    expect(
      read.manifest.transformations
        .filter((step) => step.stepKind === "redacted")
        .map((step) => [step.transformerId, step.transformerVersion]),
    ).toEqual(Array.from({ length: 4 }, () => ["sbi-shinsei-token-sanitizer", "v3"]));
  });
});

test("report persistence refuses binary text re-encoding and an invalid report month", async () => {
  for (const artifact of [
    {
      dataset: "monthly-report-pdf",
      filename: "monthly-report-2099-01.pdf",
      mediaType: "application/pdf",
      body: "%PDF-\u00ff",
    },
    {
      dataset: "monthly-report-pdf",
      filename: "monthly-report-0000-01.pdf",
      mediaType: "application/pdf",
      body: new TextEncoder().encode("%PDF-synthetic").buffer,
    },
  ]) {
    await expect(
      buildSharedRunPlan({ manifest: manifestOf(), artifacts: [artifact], identity: IDENTITY }),
    ).rejects.toThrow("shared_report_invalid");
  }
});

test("a stored monthly report is a complete document unit with its month range and report", async () => {
  const bytes = new TextEncoder().encode("%PDF-synthetic");
  const plan = await buildSharedRunPlan({
    manifest: manifestOf(),
    artifacts: [
      {
        dataset: "monthly-report-pdf",
        filename: "monthly-report-2099-01.pdf",
        mediaType: "application/pdf",
        body: bytes.buffer,
      },
    ],
    identity: IDENTITY,
  });
  const pdf = plan.artifacts.find((artifact) => artifact.role === "provider_document")!;
  expect(pdf.artifactKey).toBe(`monthly-report-2099-01-${pdf.sha256}.pdf`);
  expect(pdf.unitKey).toBe("monthly-report-2099-01");
  expect(plan.run.requestedScope).toEqual({
    scopeKind: "full_snapshot",
    startValue: null,
    endValue: null,
    unitKeys: [],
  });
  expect(plan.run.units).toEqual([
    {
      unitKey: "monthly-report-2099-01",
      unitKind: "document",
      artifactCount: 1,
      coverageStatus: "complete",
    },
  ]);
  expect(plan.run.ranges).toEqual([
    {
      rangeKey: "monthly-report-2099-01:month",
      rangeKind: "declared_coverage",
      precision: "month",
      basis: "source",
      startValue: "2099-01",
      endValue: "2099-01",
      unitKey: "monthly-report-2099-01",
    },
  ]);
  expect(plan.run.reports).toEqual([
    {
      reportRef: "monthly-report-2099-01-terminal",
      reportKind: "terminal",
      scope: "unit",
      outcome: "success",
      unitKey: "monthly-report-2099-01",
    },
  ]);
  expect(plan.run.transformations).toEqual([
    {
      transformationId: `${pdf.artifactKey}:decoded`,
      stepKind: "extracted",
      transformerId: "sbi-shinsei-report-pdf-extractor",
      transformerVersion: "v1",
      inputArtifactKeys: [],
      outputArtifactKey: pdf.artifactKey,
    },
  ]);
  // The run's manifest names no unit.
  expect(
    plan.artifacts.find((artifact) => artifact.artifactKey === "manifest.json")?.unitKey,
  ).toBeUndefined();
});
