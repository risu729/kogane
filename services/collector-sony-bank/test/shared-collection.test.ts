// U09 for Sony Bank: the shared DATA target. Synthetic fixtures only — no
// provider is contacted and no value here is real.
//
// Acceptance rows: G1-01 (a failed put writes no terminal), G1-02 (the
// terminal follows every put and its references match what is stored), G1-08
// (a partial run states its coverage gap), G1-09 (a failed run persists no
// artifact), G1-15 (shared mode never calls the legacy importer or bucket),
// G3-07/G3-08 (no credential or provider text in what is written or logged,
// and the importer's central-safety invariants are re-checked before a byte
// is planned).
import { describe, expect, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { vaultBindings } from "../../../packages/collection/test/login-fixture";
import {
  objectKey,
  readTerminal,
  terminalKey,
  verifyReferencedObjects,
} from "../../../packages/collection/src/index";
import {
  artifactRole,
  assertCentralSafe,
  persistRefusalCode,
  persistSharedRun,
  sharedRunDiagnostic,
  sonyBankRunPlan,
  type SharedRunInput,
} from "../src/shared-collection";
import { runSharedCollection } from "../src/worker";

const runId = "123e4567-e89b-42d3-a456-426614174000";
const schemaVersion = "sony-bank-worker-poc-v2";

function input(overrides: Partial<SharedRunInput> = {}): SharedRunInput {
  return {
    schemaVersion,
    runId,
    startedAt: "2026-09-11T21:00:00.000Z",
    completedAt: "2026-09-11T21:02:00.000Z",
    status: "success",
    window: { from: "2026-09-01", to: "2026-09-11" },
    transactionCount: 2,
    artifacts: [
      {
        dataset: "gross-balance",
        filename: "gross-balance.json",
        mediaType: "application/json",
        body: '{"synthetic":"balance"}',
      },
      {
        dataset: "yen-history-page-0001",
        filename: "yen-history-page-0001.json",
        mediaType: "application/json",
        body: '{"synthetic":"page"}',
      },
      {
        dataset: "yen-history-csv",
        filename: "yen-history.csv",
        mediaType: "text/csv; charset=Shift_JIS",
        body: "synthetic,csv\n",
      },
      {
        dataset: "wallet-history-202609",
        filename: "wallet-history-2026-09.html",
        mediaType: "text/html; charset=UTF-8",
        body: "<html><body>synthetic</body></html>",
      },
      {
        dataset: "collection-summary",
        filename: "collection-summary.json",
        mediaType: "application/json",
        body: '{"schemaVersion":"sony-bank-collection-summary-v2"}',
      },
    ],
    failures: [],
    ...overrides,
  };
}

describe("G1-02 shared mode persists every artifact and then the terminal", () => {
  test("a terminal cannot claim a contiguous WALLET range across an omitted or duplicate month", async () => {
    const { artifacts } = input();
    const month = artifacts.find((entry) => entry.dataset === "wallet-history-202609")!;
    const page = (key: string) => ({
      ...month,
      dataset: `wallet-history-${key}`,
      filename: `wallet-history-${key.slice(0, 4)}-${key.slice(4)}.html`,
    });
    // The last case has as many pages as the range has months.
    for (const keys of [
      ["202607"],
      ["202609"],
      ["202610", "202611", "202612", "202613"],
      ["unknown"],
      ["202607", "202607"],
    ]) {
      const refusal = await sonyBankRunPlan(
        input({ artifacts: [...artifacts, ...keys.map(page)] }),
      ).catch((error: unknown) => error);
      expect(persistRefusalCode(refusal)).toBe("wallet_month_inventory_invalid");
    }
    const contiguous = await sonyBankRunPlan(
      input({
        artifacts: [...artifacts, page("202608")],
      }),
    );
    expect(contiguous.run.ranges.find((range) => range.rangeKey === "wallet-months")).toMatchObject(
      {
        startValue: "2026-08",
        endValue: "2026-09",
      },
    );
  });

  test("objects, roles and the terminal describe what is stored", async () => {
    const bucket = new FakeR2Bucket();
    const run = input();
    const outcome = await persistSharedRun(bucket, run);
    expect(outcome.result.outcome).toBe("persisted");
    if (outcome.result.outcome !== "persisted") throw new Error("unreachable");

    // The terminal is the last object written.
    expect(bucket.putKeys.at(-1)).toBe(terminalKey("sony-bank", runId));
    expect(bucket.putKeys.filter((key) => key.startsWith("runs/"))).toEqual([
      terminalKey("sony-bank", runId),
    ]);

    const read = await readTerminal(bucket, "sony-bank", runId);
    expect(read.outcome).toBe("found");
    if (read.outcome !== "found") throw new Error("unreachable");
    const manifest = read.manifest;
    expect(manifest.providerOutcome).toBe("success");
    expect(manifest.coverageStatus).toBe("complete");
    expect(manifest.safeErrorCode).toBeUndefined();
    expect(manifest.producer).toBe("collector-sony-bank");
    expect(manifest.producerVersion).toBe(schemaVersion);
    expect(manifest.requestedScope).toEqual({
      scopeKind: "date_range",
      startValue: "2026-09-01",
      endValue: "2026-09-11",
      unitKeys: ["account"],
    });
    // The unit counts the five provider artifacts; the run manifest belongs to
    // the run and names no unit (ADR 0021).
    expect(manifest.units).toEqual([
      { unitKey: "account", unitKind: "account", artifactCount: 5, coverageStatus: "complete" },
    ]);
    expect(
      manifest.artifacts.find((artifact) => artifact.artifactKey === "manifest.json")?.unitKey,
    ).toBeUndefined();
    expect(manifest.ranges.map((range) => range.rangeKey)).toEqual([
      "request-window",
      "wallet-months",
    ]);
    expect(manifest.reports).toEqual([
      { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: "success" },
    ]);
    expect(
      manifest.artifacts.map((artifact) => [artifact.artifactKey, artifact.role] as const),
    ).toEqual([
      ["collection-summary.json", "collector_summary"],
      ["gross-balance.json", "provider_response"],
      ["manifest.json", "collector_manifest"],
      ["wallet-history-2026-09.html", "sanitized_provider_capture"],
      ["yen-history-page-0001.json", "provider_response"],
      ["yen-history.csv", "provider_export"],
    ]);
    // The wallet statement was redacted by the collector and the provider
    // bytes were not retained, which the terminal records rather than implies.
    expect(manifest.transformations).toEqual([
      {
        transformationId: "redacted:wallet-history-2026-09.html",
        stepKind: "redacted",
        transformerId: "sony-bank-worker",
        transformerVersion: schemaVersion,
        inputArtifactKeys: [],
        outputArtifactKey: "wallet-history-2026-09.html",
      },
    ]);

    // Every reference resolves to bytes of the declared size and digest.
    expect(await verifyReferencedObjects(bucket, manifest)).toMatchObject({
      outcome: "ok",
      problems: [],
    });
    for (const artifact of manifest.artifacts) {
      expect(artifact.storageRef).toEqual({ store: "DATA", key: objectKey(artifact.sha256) });
    }

    // The collector manifest names the content-addressed keys, not a bucket
    // path that was never written.
    const stored = manifest.artifacts.find((entry) => entry.artifactKey === "manifest.json")!;
    const body = await bucket.get(stored.storageRef.key);
    const decoded = JSON.parse(new TextDecoder().decode(new Uint8Array(await body!.arrayBuffer())));
    expect(decoded.source).toBe("sony-bank");
    expect(decoded.artifacts.map((entry: { key: string }) => entry.key).sort()).toEqual(
      manifest.artifacts
        .filter((entry) => entry.artifactKey !== "manifest.json")
        .map((entry) => entry.storageRef.key)
        .sort(),
    );
  });

  test("the role of each dataset matches the central contract's vocabulary", () => {
    expect(artifactRole("collection-summary")).toBe("collector_summary");
    expect(artifactRole("wallet-history-202609")).toBe("sanitized_provider_capture");
    expect(artifactRole("foreign-history-usd-csv")).toBe("provider_export");
    expect(artifactRole("foreign-history-usd-page-0001")).toBe("provider_response");
  });

  test("the same run written twice is a resend, not a second run", async () => {
    const bucket = new FakeR2Bucket();
    await persistSharedRun(bucket, input());
    const objects = bucket.entries.size;
    const again = await persistSharedRun(bucket, input());
    expect(again.result.outcome).toBe("already_persisted");
    expect(bucket.entries.size).toBe(objects);
  });
});

describe("G1-08/G1-09 the outcome of the run survives persistence", () => {
  test("a partial run states the coverage gap with a safe code", async () => {
    const bucket = new FakeR2Bucket();
    const run = input({
      status: "partial",
      failures: [
        { operation: "collect", errorType: "SonyBankError", message: "collector_request_failed" },
      ],
    });
    const outcome = await persistSharedRun(bucket, run);
    expect(outcome.result.outcome).toBe("persisted");
    const read = await readTerminal(bucket, "sony-bank", runId);
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest.providerOutcome).toBe("partial");
    expect(read.manifest.coverageStatus).toBe("partial");
    expect(read.manifest.safeErrorCode).toBe("collector_partial");
    expect(read.manifest.units[0]?.safeErrorCode).toBe("collector_partial");
  });

  test("a failed run persists no artifact and stays a failure", async () => {
    const bucket = new FakeR2Bucket();
    const run = input({
      status: "failed",
      artifacts: [],
      transactionCount: 0,
      failures: [{ operation: "collect", errorType: "Error", message: "collector_request_failed" }],
    });
    const outcome = await persistSharedRun(bucket, run);
    expect(outcome.result.outcome).toBe("persisted");
    expect(outcome.artifactCount).toBe(0);
    const read = await readTerminal(bucket, "sony-bank", runId);
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest.providerOutcome).toBe("failed");
    expect(read.manifest.coverageStatus).toBe("unknown");
    expect(read.manifest.safeErrorCode).toBe("collector_failed");
    expect(read.manifest.artifacts).toEqual([]);
    expect([...bucket.entries.keys()]).toEqual([terminalKey("sony-bank", runId)]);
  });

  test("a run whose artifacts were collected never claims a failure", async () => {
    const plan = await sonyBankRunPlan(input({ status: "failed" }));
    // The failure mapping is what drops the artifacts; the manifest says so.
    expect(plan.artifacts).toEqual([]);
    expect(plan.run.providerOutcome).toBe("failed");
  });
});

describe("a core run that stopped at a step keeps only the finished steps (ADR 0099 amendment 2026-11-18)", () => {
  const balance = {
    dataset: "gross-balance",
    filename: "gross-balance.json",
    mediaType: "application/json",
    body: '{"synthetic":"balance"}',
  };
  const monthlyCsv = {
    dataset: "yen-history-csv",
    filename: "monthly-yen-history.csv",
    mediaType: "text/csv",
    body: "synthetic,monthly\n",
  };
  const retainedCsv = {
    dataset: "yen-history-csv",
    filename: "yen-history.csv",
    mediaType: "text/csv",
    body: "synthetic,retained\n",
  };
  const stoppedAtRetained = {
    completed: ["login", "gross-balance", "monthly-history"],
    failed: "retained-history",
    notAttempted: ["wallet"],
  } as const;
  const stopped = (overrides: Partial<SharedRunInput> = {}) =>
    input({
      status: "partial",
      window: { from: null, to: "2026-09-11" },
      transactionCount: null,
      artifacts: [balance, monthlyCsv],
      failures: [
        {
          operation: "retained-history",
          errorType: "SonyBankError",
          message: "collector_request_failed",
          diagnostics: { stage: "history", reason: "http_error", currency: "USD" },
        },
      ],
      coreSteps: stoppedAtRetained,
      ...overrides,
    });

  test("the terminal and manifest state the stopped step, the partial scope and no total", async () => {
    const bucket = new FakeR2Bucket();
    const outcome = await persistSharedRun(bucket, stopped());
    expect(outcome.result.outcome).toBe("persisted");
    const read = await readTerminal(bucket, "sony-bank", runId);
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest).toMatchObject({
      providerOutcome: "partial",
      coverageStatus: "partial",
      safeErrorCode: "core_retained_history_failed",
      requestedScope: { scopeKind: "full_snapshot", startValue: null, endValue: "2026-09-11" },
    });
    expect(read.manifest.units).toEqual([
      expect.objectContaining({ coverageStatus: "partial", artifactCount: 2 }),
    ]);
    expect(read.manifest.units[0]?.safeErrorCode).toBe("core_retained_history_failed");
    expect(read.manifest.ranges.map((range) => range.rangeKey)).toEqual(["request-window"]);
    const manifestEntry = read.manifest.artifacts.find((a) => a.artifactKey === "manifest.json")!;
    const manifest = JSON.parse(
      new TextDecoder().decode(bucket.entries.get(manifestEntry.storageRef.key)!.bytes),
    );
    expect(manifest.coreSteps).toEqual(stoppedAtRetained);
    expect(manifest.transactionCount).toBeNull();
    expect(manifest.failures).toEqual([
      {
        operation: "retained-history",
        errorType: "SonyBankError",
        message: "collector_request_failed; stage=history; reason=http_error; currency=USD",
      },
    ]);
  });

  test("an allowlisted reason outranks the step code, as ADR 0092 requires", async () => {
    const plan = await sonyBankRunPlan(
      stopped({
        failures: [
          {
            operation: "retained-history",
            errorType: "SonyBankError",
            message: "collector_request_failed",
            diagnostics: { stage: "history-csv", reason: "history_csv_count_mismatch" },
          },
        ],
      }),
    );
    expect(plan.run.safeErrorCode).toBe("history_csv_count_mismatch");
    expect(plan.run.units[0]?.safeErrorCode).toBe("history_csv_count_mismatch");
  });

  // Each refusal is its own test, so a check that stops refusing one of them
  // fails that test alone.
  for (const [name, artifacts, coreSteps] of [
    // A canonical history name is the parser input; only the retained step writes it.
    ["canonical history before retained", [balance, monthlyCsv, retainedCsv], stoppedAtRetained],
    // An unprefixed month-window file would read as the retained range.
    [
      "unprefixed month window",
      [balance, { ...monthlyCsv, filename: "yen-history.csv" }],
      stoppedAtRetained,
    ],
    [
      "summary",
      [
        balance,
        {
          dataset: "collection-summary",
          filename: "collection-summary.json",
          mediaType: "application/json",
          body: "{}",
        },
      ],
      stoppedAtRetained,
    ],
    [
      "WALLET month",
      [
        balance,
        {
          dataset: "wallet-history-202609",
          filename: "wallet-history-2026-09.html",
          mediaType: "text/html; charset=UTF-8",
          body: "<html></html>",
        },
      ],
      stoppedAtRetained,
    ],
    [
      "month window before it finished",
      [balance, monthlyCsv],
      {
        completed: ["login", "gross-balance"],
        failed: "monthly-history",
        notAttempted: ["retained-history", "wallet"],
      },
    ],
    // The Processor reads the stored name, not the dataset: a balance
    // stored under a history name would register as that history.
    [
      "balance under another name",
      [{ ...balance, filename: "yen-history.csv" }],
      stoppedAtRetained,
    ],
    // A `monthly-` prefix on a name that is not the dataset's own.
    [
      "month window under a foreign name",
      [balance, { ...monthlyCsv, filename: "monthly-foreign-history-usd.csv" }],
      stoppedAtRetained,
    ],
    [
      "canonical history under another dataset's name",
      [balance, { ...retainedCsv, filename: "foreign-history-usd.csv" }],
      {
        completed: ["login", "gross-balance", "monthly-history", "retained-history"],
        failed: "wallet",
        notAttempted: [],
      },
    ],
    // A core artifact belongs to the account unit; a unit of its own could
    // be reported complete apart from the stopped run.
    [
      "core artifact in its own unit",
      [{ ...balance, unitKey: "document-0001" }],
      stoppedAtRetained,
    ],
  ] as const)
    test(`a step-stopped core run never writes what a finished step did not produce: ${name}`, async () => {
      await expect(sonyBankRunPlan(stopped({ artifacts, coreSteps }))).rejects.toThrow(
        "core_partial_scope_invalid",
      );
    });

  test("a refusal is logged by its closed code only", async () => {
    const refusal = await sonyBankRunPlan(stopped({ status: "success", failures: [] })).catch(
      (error: unknown) => error,
    );
    expect(persistRefusalCode(refusal)).toBe("core_partial_scope_invalid");
    expect(persistRefusalCode(new Error("storage unavailable"))).toBe("persistence_failed");
    expect(persistRefusalCode("core_partial_scope_invalid")).toBe("persistence_failed");
  });

  test("a stopped core run is never a success: that outcome would make it parseable", async () => {
    await expect(sonyBankRunPlan(stopped({ status: "success", failures: [] }))).rejects.toThrow(
      "core_partial_scope_invalid",
    );
  });

  test("a stopped core run keeping exactly its finished steps' names is planned", async () => {
    const finished = await sonyBankRunPlan(
      stopped({
        artifacts: [balance, retainedCsv, monthlyCsv],
        coreSteps: {
          completed: ["login", "gross-balance", "monthly-history", "retained-history"],
          failed: "wallet",
          notAttempted: [],
        },
        failures: [{ operation: "wallet", errorType: "SonyBankError", message: "x" }],
      }),
    );
    expect(finished.run.safeErrorCode).toBe("core_wallet_failed");
    expect(finished.artifacts.map((artifact) => artifact.artifactKey)).toEqual([
      "gross-balance.json",
      "yen-history.csv",
      "monthly-yen-history.csv",
      "manifest.json",
    ]);
  });
});

describe("G3-08 the central-safety invariants are re-checked before a byte is planned", () => {
  const wallet = (body: string) => ({
    dataset: "wallet-history-202609",
    filename: "wallet-history-2026-09.html",
    mediaType: "text/html; charset=UTF-8",
    body,
  });

  test("the synthetic run passes the same checks the importer applies", () => {
    for (const artifact of input().artifacts) {
      expect(() =>
        assertCentralSafe(artifact, new TextEncoder().encode(artifact.body as string)),
      ).not.toThrow();
    }
  });

  test("a wallet page that kept a session id or a hidden value fails the run", async () => {
    await expect(
      sonyBankRunPlan(
        input({
          artifacts: [wallet('<html><a href="/wallet;jsessionid=synthetic-session">x</a></html>')],
        }),
      ),
    ).rejects.toThrow("artifact_html_redaction_invalid");
    await expect(
      sonyBankRunPlan(
        input({
          artifacts: [wallet('<html><input type="hidden" name="cc" value="synthetic"></html>')],
        }),
      ),
    ).rejects.toThrow("artifact_html_redaction_invalid");
    // The collector's own sanitizer output is what passes.
    expect(() =>
      assertCentralSafe(
        wallet('<html><input type="hidden" name="cc" value=""></html>'),
        new TextEncoder().encode('<html><input type="hidden" name="cc" value=""></html>'),
      ),
    ).not.toThrow();
  });

  test("a JSON payload with a credential field fails the run", async () => {
    await expect(
      sonyBankRunPlan(
        input({
          artifacts: [
            {
              dataset: "gross-balance",
              filename: "gross-balance.json",
              mediaType: "application/json",
              body: '{"balance":1,"nested":[{"loginPwd":"synthetic"}]}',
            },
          ],
        }),
      ),
    ).rejects.toThrow("artifact_secret_field_present");
  });
});

describe("G1-01 a failed put leaves no terminal", () => {
  test("the run reports incomplete with a resumable checkpoint", async () => {
    const run = input();
    const plan = await sonyBankRunPlan(run);
    const failing = plan.artifacts.at(-1)!;
    const bucket = new FakeR2Bucket({ failPut: new Set([objectKey(failing.sha256)]) });
    const outcome = await persistSharedRun(bucket, run);
    expect(outcome.result.outcome).toBe("incomplete");
    if (outcome.result.outcome !== "incomplete") throw new Error("unreachable");
    expect(outcome.result.reasonCode).toBe("object_put_failed");
    expect((await readTerminal(bucket, "sony-bank", runId)).outcome).toBe("missing");
    expect(outcome.result.checkpoint.pendingArtifactKeys).toContain(failing.artifactKey);

    // G3-08: the checkpoint that is logged carries codes and counts only.
    const diagnostic = sharedRunDiagnostic(run, outcome);
    expect(diagnostic).toEqual({
      event: "sony-bank-shared-collection",
      runId,
      status: "success",
      persistence: "incomplete",
      artifactCount: plan.artifacts.length,
      reasonCode: "object_put_failed",
      persistedCount: outcome.result.checkpoint.persistedArtifactKeys.length,
      pendingCount: outcome.result.checkpoint.pendingArtifactKeys.length,
    });
    expect(JSON.stringify(diagnostic)).not.toContain("synthetic");
  });
});

describe("G1-15 shared mode writes once", () => {
  test("a shared-target run touches neither the legacy bucket nor the importer", async () => {
    const data = new FakeR2Bucket();
    let legacyWrites = 0;
    let imports = 0;
    const records: Record<string, unknown>[] = [];
    const spies = [
      spyOn(console, "log").mockImplementation((value) =>
        records.push(JSON.parse(String(value)) as Record<string, unknown>),
      ),
      spyOn(console, "error").mockImplementation((value) =>
        records.push(JSON.parse(String(value)) as Record<string, unknown>),
      ),
    ];
    try {
      const response = await runSharedCollection(
        {
          COLLECTOR_SCHEMA_VERSION: schemaVersion,
          COLLECTION_TARGET: "shared",
          // No saved login: the run ends before any provider request.
          ...vaultBindings({ status: "none" }),
          DATA: data,
          SNAPSHOTS: {
            put: async () => {
              legacyWrites += 1;
              throw new Error("the legacy bucket must not be written in shared mode");
            },
          },
          RAW_EVIDENCE_IMPORTER: {
            fetch: async () => {
              imports += 1;
              return Response.json({ status: "sealed" });
            },
          },
        } as unknown as Env,
        { range: "all", from: "2099-01-01", to: "2099-01-02" },
      );
      const body = response as { status: string; persistence: string };
      expect(response.status).not.toBe("success");
      expect(body.status).toBe("failed");
      expect(body.persistence).toBe("persisted");
      expect(legacyWrites).toBe(0);
      expect(imports).toBe(0);
      expect([...data.entries.keys()].filter((key) => key.startsWith("runs/"))).toHaveLength(1);
      // G3-07/G3-08: nothing about the credential reaches the log.
      expect(JSON.stringify(records)).not.toContain("SONY_BANK_CREDENTIAL_JSON");
      expect(records.some((record) => record.event === "sony-bank-shared-collection")).toBe(true);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe("a product Kogane does not collect is noticed (ADR 0152)", () => {
  const usage = async (body: unknown, overrides: Partial<SharedRunInput> = {}) => {
    const artifacts = input().artifacts.map((artifact) =>
      artifact.dataset === "gross-balance"
        ? { ...artifact, body: typeof body === "string" ? body : JSON.stringify(body) }
        : artifact,
    );
    const plan = await sonyBankRunPlan(input({ core: true, artifacts, ...overrides }));
    return plan.run.reports.find((report) => report.reportRef === "usage-check.other-products")
      ?.outcome;
  };
  /** The overall balance with two ordinary deposits, one of them shown; `row` changes one product. */
  const gross = (type?: string, row: Record<string, string> = {}) => ({
    errors: [] as unknown[],
    assetBalAcTypTyp: Array.from({ length: 11 }, (_, index) => {
      const key = String(index + 1).padStart(3, "0");
      return {
        assetGrsBalanceAccountType: key,
        assetItmDispFlg: key === "001" || key === "003" ? "1" : "0",
        assetAcqRsltFlg: key === "008" || key === "010" ? "0" : "1",
        assetBalance: key === "001" ? "1000" : "0",
        ...(key === type ? row : {}),
      };
    }),
    loanBalAcTypTyp: ["012", "013", "014", "015"].map((key) => ({
      loanGrsBalanceAccountType: key,
      loanItmDispFlg: "0",
      loanAcqRsltFlg: "1",
      loanBalance: "0",
      ...(key === type ? row : {}),
    })),
  });

  test("only ordinary deposits shown reads unused; any other shown row reads in use", async () => {
    expect(await usage(gross())).toBe("success");
    expect(await usage(gross("002", { assetItmDispFlg: "1" }))).toBe("partial");
    // Shown, though the bank could not read its balance.
    expect(await usage(gross("008", { assetItmDispFlg: "1" }))).toBe("partial");
    expect(await usage(gross("013", { loanItmDispFlg: "1", loanBalance: "5" }))).toBe("partial");
  });

  test("a hidden row with a balance, another shape or no balance page is unreadable", async () => {
    expect(await usage(gross("005", { assetBalance: "5" }))).toBe("failed");
    expect(await usage(gross("005", { assetItmDispFlg: "2" }))).toBe("failed");
    // Hidden, but only because its balance may not have been read.
    expect(await usage(gross("002", { assetAcqRsltFlg: "0" }))).toBe("failed");
    for (const body of ['{"synthetic":"balance"}', "null"])
      expect(await usage(body)).toBe("failed");
    expect(await usage(gross(), { status: "failed", artifacts: [] })).toBe("failed");
  });

  test("a list that is not whole is unreadable, and never fails the run", async () => {
    const whole = gross();
    const assets = whole.assetBalAcTypTyp;
    for (const body of [
      { ...whole, assetBalAcTypTyp: assets.slice(0, 1) },
      { ...whole, assetBalAcTypTyp: [...assets.slice(0, 10), assets[0]] },
      { ...whole, assetBalAcTypTyp: [...assets.slice(0, 10), null] },
      { ...whole, loanBalAcTypTyp: [null] },
      { ...whole, loanBalAcTypTyp: whole.loanBalAcTypTyp.map(() => ({})) },
      { ...whole, errors: [{ code: "synthetic" }] },
    ])
      expect(await usage(body)).toBe("failed");
  });

  test("a supplement's run does not answer", async () => {
    expect(await usage(gross(), { core: false })).toBeUndefined();
  });
});
