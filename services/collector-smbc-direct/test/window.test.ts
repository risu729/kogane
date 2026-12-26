import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { artifactRequest } from "../../../packages/application/src/collection/descriptors";
import { readTerminal } from "../../../packages/collection/src/index";
import { encryptJson } from "../src/crypto";
import * as smbc from "../src/smbc";
import { runPrefix, storeBytes, storeJson } from "../src/storage";
import { buildSharedRunPlan, manifestBytes } from "../src/shared-collection";
import type { BackfillManifest, BackfillProgress, DateRange, StoredArtifact } from "../src/types";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
}));
const { SmbcBackfillSession } = await import("../src/session");
const { default: worker } = await import("../src/worker");
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  setSystemTime();
});

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const encoder = new TextEncoder();

async function harness(
  saved?: Partial<BackfillProgress>,
  foreignFailure?: string,
  yenBalanceFailure?: string,
) {
  const bucket = new FakeR2Bucket();
  const values = new Map<string, unknown>();
  const alarms: number[] = [];
  const requested: DateRange[] = [];
  let yenReads = 0;
  const foreignRequested: DateRange[] = [];
  const artifacts: StoredArtifact[] = [];
  if (saved) {
    const prefix = runPrefix(saved.startedAt!, saved.runId!);
    // A previously finished January chunk is retained byte-for-byte on resume.
    if (saved.completedChunks === 1) {
      const range = { start: "2099-01-01", end: "2099-01-31" };
      artifacts.push(
        await storeBytes({
          bucket: bucket as unknown as R2Bucket,
          key: `${prefix}/transactions/20990101-20990131.raw.json.sjis`,
          bytes: encoder.encode('{"rows":[]}'),
          mediaType: "application/json",
          artifact: { dataset: "transactions-raw", range },
        }),
        await storeJson({
          bucket: bucket as unknown as R2Bucket,
          key: `${prefix}/transactions/20990101-20990131.normalized.json`,
          value: { range, transactions: [] },
          artifact: { dataset: "transactions-normalized", range },
        }),
      );
    }
    values.set("progress", { phase: "partial", transactionCount: 0, ...saved });
    values.set("artifacts", artifacts);
  }
  const challenge = await encryptJson(
    { expiresAt: "2099-04-01T00:00:00Z", account: { branchNo: "123", accountNo: "0012345" } },
    KEY,
  );
  values.set("challenge", challenge);
  const profile = {
    continueSession: async () => undefined,
    getBalance: async () => {
      yenReads++;
      if (yenBalanceFailure) throw new Error(yenBalanceFailure);
      return {
        rawBytes: encoder.encode('{"balance":0}'),
        rawContentType: "application/json",
        currency: "JPY",
        amount: 0,
      };
    },
    getTransactions: async (range: DateRange) => {
      requested.push(range);
      return {
        rawBytes: encoder.encode('{"rows":[]}'),
        rawContentType: "application/json",
        transactions: [],
        depositsTotal: 0,
        withdrawalsTotal: 0,
      };
    },
    getForeignBalance: async () => ({
      currency: "AUD",
      amount: "123.45",
      yenEquivalent: "12000",
      referenceRate: "97.205",
      account: {
        basis: "authenticated-request-v1",
        accountType: "foreign-ordinary",
        branchCode: "0123",
        accountNumber: "001234",
      },
    }),
    getForeignHistory: async (range: DateRange) => {
      foreignRequested.push(range);
      if (foreignFailure) throw new Error(foreignFailure);
      return { currency: "AUD", range, emptyCode: "PC-AIFDDT1-00134-E", transactions: [] };
    },
    export: () => ({ account: { branchNo: "123", accountNo: "0012345" } }),
    logout: async () => undefined,
  } as unknown as smbc.DirectProfile;
  const login = spyOn(smbc, "finishLogin").mockResolvedValue(profile);
  const imported = spyOn(smbc.DirectProfile, "import").mockReturnValue(profile);
  restores.push(
    () => login.mockRestore(),
    () => imported.mockRestore(),
  );
  const state = {
    storage: {
      get: async (name: string) => values.get(name),
      put: async (name: string | Record<string, unknown>, value?: unknown) => {
        if (typeof name === "string") values.set(name, value);
        else for (const [field, item] of Object.entries(name)) values.set(field, item);
      },
      delete: async (name: string) => values.delete(name),
      setAlarm: async (time: number) => {
        alarms.push(time);
      },
      deleteAlarm: async () => undefined,
    },
  } as unknown as DurableObjectState;
  const session = new SmbcBackfillSession(state, {
    DEFAULT_BACKFILL_FROM: "2099-03-01",
    SESSION_ENCRYPTION_KEY: KEY,
    COLLECTOR_SCHEMA_VERSION: "smbc-direct-backfill-worker-poc-v2",
    DATA: bucket,
  } as unknown as Env);
  return {
    session,
    values,
    bucket,
    requested,
    foreignRequested,
    artifacts,
    alarms,
    challenge,
    allowYenBalance: () => {
      yenBalanceFailure = undefined;
    },
    yenReads: () => yenReads,
  };
}

test("10:00 JST approval completes only closed days, then the next backfill includes the newly closed day", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness();
  const first = await h.session.finishAndStart();
  expect(first.progress).toMatchObject({ to: "2099-03-01", totalChunks: 1 });
  expect(h.foreignRequested).toEqual([
    { start: "2098-12-01", end: "2098-12-31" },
    { start: "2099-01-01", end: "2099-01-31" },
    { start: "2099-02-01", end: "2099-02-28" },
    { start: "2099-03-01", end: "2099-03-01" },
  ]);
  await h.session.alarm();
  expect(h.requested).toEqual([{ start: "2099-03-01", end: "2099-03-01" }]);
  const read = await readTerminal(h.bucket, "smbc-direct", first.progress.runId!);
  if (read.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(read.manifest.coverageStatus).toBe("complete");
  expect(read.manifest.requestedScope.endValue).toBe("2099-03-01");
  expect(
    read.manifest.ranges
      .filter((range) => range.rangeKind === "declared_coverage" && range.unitKey === "account")
      .map((range) => range.endValue),
  ).toEqual(["2099-03-01"]);
  expect(await h.session.getStatus()).toMatchObject({
    phase: "success",
    publicationStatus: "persisted",
  });

  setSystemTime(new Date("2099-03-03T01:00:00.000Z"));
  h.values.set("challenge", h.challenge);
  const second = await h.session.finishAndStart();
  expect(second.progress.to).toBe("2099-03-02");
  expect(second.progress.runId).not.toBe(first.progress.runId);
  await h.session.alarm();
  expect(h.requested.at(-1)).toEqual({ start: "2099-03-01", end: "2099-03-02" });
  const next = await readTerminal(h.bucket, "smbc-direct", second.progress.runId!);
  if (next.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(next.manifest.coverageStatus).toBe("complete");
  expect(next.manifest.requestedScope.endValue).toBe("2099-03-02");
});

test("an unreviewed nonempty AUD response keeps the run partial and never turns missing movements into zero", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness(undefined, "foreign_nonempty_unreviewed");
  const started = await h.session.finishAndStart();
  await h.session.alarm();
  expect(await h.session.getStatus()).toMatchObject({
    phase: "partial",
    lastErrorCode: "foreign_nonempty_unreviewed",
    foreignOrdinary: {
      balance: { status: "success" },
      history: { status: "partial", failureCode: "foreign_nonempty_unreviewed" },
    },
  });
  const terminal = await readTerminal(h.bucket, "smbc-direct", started.progress.runId!);
  if (terminal.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(terminal.manifest.units).toContainEqual(
    expect.objectContaining({
      unitKey: "foreign-ordinary-aud-history",
      coverageStatus: "partial",
      safeErrorCode: "foreign_nonempty_unreviewed",
    }),
  );
  expect(
    terminal.manifest.artifacts.filter((artifact) =>
      artifact.artifactKey.startsWith("foreign-ordinary-aud/history/"),
    ),
  ).toHaveLength(0);
});

test("a resumed run cannot finish with monthly history but no yen balance", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness(undefined, undefined, "balance_value_missing");
  await expect(h.session.finishAndStart()).rejects.toThrow("balance_value_missing");
  const failed = await h.session.getStatus();
  expect(failed.phase).toBe("partial");
  const firstForeign = [...h.foreignRequested];
  const retained = [...(h.values.get("artifacts") as StoredArtifact[])];
  expect(retained.some((a) => a.dataset === "balance-normalized")).toBe(false);
  expect(h.requested).toEqual([]);

  // An additional approval is supplied by the fixture. The provider's next
  // balance reading is successful. The original month and AUD data stay fixed.
  setSystemTime(new Date("2099-03-03T01:00:00.000Z"));
  h.values.set("challenge", h.challenge);
  h.allowYenBalance();
  const resumed = await h.session.finishAndStart();
  expect(resumed.progress.runId).toBe(failed.runId);
  await h.session.alarm();
  expect(await h.session.getStatus()).toMatchObject({
    phase: "success",
    publicationStatus: "persisted",
  });
  expect(h.requested).toEqual([{ start: "2099-03-01", end: "2099-03-01" }]);
  expect(h.foreignRequested).toEqual(firstForeign);
  const artifacts = h.values.get("artifacts") as StoredArtifact[];
  expect(artifacts).toEqual(expect.arrayContaining(retained));
  expect(artifacts.filter((a) => a.dataset === "balance-raw")).toHaveLength(1);
  expect(artifacts.filter((a) => a.dataset === "balance-normalized")).toHaveLength(1);
  const stored = await h.bucket.get(
    `${runPrefix(failed.startedAt!, failed.runId!)}/balance.normalized.json`,
  );
  expect(JSON.parse(new TextDecoder().decode(await stored!.arrayBuffer()))).toMatchObject({
    observedAt: "2099-03-03T01:00:00.000Z",
  });
  expect(h.yenReads()).toBe(2);
  const original = await readTerminal(h.bucket, "smbc-direct", failed.runId!);
  if (original.outcome !== "found") throw new Error("missing synthetic partial terminal");
  expect(original.manifest.coverageStatus).toBe("partial");
  const continuations = await h.bucket.list({
    prefix: `runs/smbc-direct/${failed.runId!}-continuation-`,
  });
  expect(continuations.objects).toHaveLength(1);
  const completion = await readTerminal(
    h.bucket,
    "smbc-direct",
    continuations.objects[0]!.key.split("/")[2]!,
  );
  if (completion.outcome !== "found") throw new Error("missing synthetic completion");
  expect(completion.manifest.coverageStatus).toBe("complete");
  expect(completion.manifest.artifacts.map((a) => a.artifactKey)).toEqual(
    expect.arrayContaining([
      "balance.raw.json.sjis",
      "balance.normalized.json",
      "transactions/20990301-20990301.normalized.json",
    ]),
  );
});

test("another failed yen balance leaves the approved continuation incomplete without collecting history", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness(undefined, undefined, "balance_value_missing");
  await expect(h.session.finishAndStart()).rejects.toThrow("balance_value_missing");
  const first = await h.session.getStatus();
  const before = [...(h.values.get("artifacts") as StoredArtifact[])];
  h.values.set("challenge", h.challenge);
  await expect(h.session.finishAndStart()).rejects.toThrow("balance_value_missing");
  expect(await h.session.getStatus()).toMatchObject({
    phase: "partial",
    runId: first.runId,
    completedChunks: 0,
    lastErrorCode: "balance_value_missing",
  });
  expect(h.values.get("artifacts")).toEqual(before);
  expect(h.requested).toEqual([]);
  expect(h.alarms).toEqual([]);
  expect(h.values.has("challenge")).toBe(false);
});

test("a staged yen balance pair is reused and an incomplete pair is never overwritten", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness();
  const { progress } = await h.session.finishAndStart();
  const initial = [...(h.values.get("artifacts") as StoredArtifact[])];
  const pair = initial.filter(
    (a) => a.dataset === "balance-raw" || a.dataset === "balance-normalized",
  );
  expect(pair).toHaveLength(2);
  const stopped = { ...progress, phase: "partial" };
  setSystemTime(new Date("2099-03-03T01:00:00.000Z"));
  h.values.set("progress", stopped);
  h.values.set("challenge", h.challenge);
  await h.session.finishAndStart();
  expect(h.values.get("artifacts")).toEqual(initial);
  expect(h.yenReads()).toBe(1);

  for (const incomplete of [
    ...pair.map((missing) => initial.filter((a) => a !== missing)),
    [...initial, pair[0]!],
    // The staging writer addresses artifacts by key even if their recorded
    // dataset is wrong. Neither a leftover key nor an alias may be replaced.
    initial.map((a) => (pair.includes(a) ? { ...a, dataset: "transactions-raw" as const } : a)),
    [...initial, { ...pair[1]!, dataset: "transactions-normalized" as const }],
    initial.map((a) => (a === pair[0] ? { ...a, collectedAt: "2099-03-01T01:00:00.000Z" } : a)),
    initial.map((a) =>
      a === pair[1] ? { ...a, key: "different-prefix/balance.normalized.json" } : a,
    ),
  ]) {
    h.values.set("artifacts", incomplete);
    h.values.set("progress", stopped);
    h.values.set("challenge", h.challenge);
    await expect(h.session.finishAndStart()).rejects.toThrow("balance_inventory_incomplete");
    expect(h.values.get("artifacts")).toEqual(incomplete);
    expect(await h.session.getStatus()).toMatchObject({
      phase: "partial",
      lastErrorCode: "balance_inventory_incomplete",
    });
    expect(h.yenReads()).toBe(1);
    expect(h.requested).toEqual([]);
  }
});

test("a yen balance failure preserves independently complete AUD balance and history units", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness(undefined, undefined, "balance_value_missing");
  await expect(h.session.finishAndStart()).rejects.toThrow("balance_value_missing");
  const progress = await h.session.getStatus();
  expect(progress.phase).toBe("partial");
  const terminal = await readTerminal(h.bucket, "smbc-direct", progress.runId!);
  if (terminal.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(terminal.manifest.units).toContainEqual(
    expect.objectContaining({
      unitKey: "account",
      coverageStatus: "partial",
      safeErrorCode: "balance_value_missing",
    }),
  );
  for (const unitKey of ["foreign-ordinary-aud-balance", "foreign-ordinary-aud-history"])
    expect(terminal.manifest.units).toContainEqual(
      expect.objectContaining({ unitKey, coverageStatus: "complete" }),
    );
  const stored = await h.bucket.get(
    `${runPrefix(progress.startedAt!, progress.runId!)}/foreign-ordinary-aud/balance.json`,
  );
  expect(JSON.parse(new TextDecoder().decode(await stored!.arrayBuffer()))).toMatchObject({
    currency: "AUD",
    account: { accountType: "foreign-ordinary", branchCode: "0123", accountNumber: "001234" },
  });
  const steps = terminal.manifest.transformations.filter(
    (step) => step.transformerId === "smbc-foreign-ordinary-sanitizer",
  );
  // The balance is a redacted page that also keeps request context; the
  // history stays a redacted page.
  expect(
    steps
      .filter((step) => step.outputArtifactKey === "foreign-ordinary-aud/balance.json")
      .map((step) => [step.stepKind, step.transformerVersion]),
  ).toEqual([
    ["redacted", "0.2.0"],
    ["generated", "0.2.0"],
  ]);
  // Registration accepts every artifact (a sanitized capture needs a
  // `redacted` step).
  const unitIds = new Map(terminal.manifest.units.map((unit, index) => [unit.unitKey, index + 1]));
  for (const artifact of terminal.manifest.artifacts)
    expect(() => artifactRequest(terminal.manifest, artifact, unitIds)).not.toThrow();
  expect(
    steps.filter((step) => step.outputArtifactKey.startsWith("foreign-ordinary-aud/history/")),
  ).not.toHaveLength(0);
  for (const step of steps.filter((step) =>
    step.outputArtifactKey.startsWith("foreign-ordinary-aud/history/"),
  ))
    expect(step).toMatchObject({ stepKind: "redacted", transformerVersion: "0.1.0" });
});

for (const [name, end, total] of [
  ["closed-day", "2099-02-28", 2],
  ["legacy approval-day", "2099-03-01", 3],
] as const) {
  test(`a stopped ${name} run resumes the next JST day with its stored window and completed chunks`, async () => {
    setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
    const h = await harness({
      runId: `synthetic-${name.replaceAll(" ", "-")}`,
      startedAt: "2099-03-01T01:00:00.000Z",
      from: "2099-01-01",
      to: end,
      completedChunks: 1,
      totalChunks: total,
    });
    const before = [...h.artifacts];
    const resumed = await h.session.finishAndStart();
    expect(resumed.progress).toMatchObject({
      from: "2099-01-01",
      to: end,
      completedChunks: 1,
      totalChunks: total,
      nextRange: { start: "2099-02-01", end: "2099-02-28" },
    });
    await h.session.alarm();
    expect(h.requested[0]).toEqual({ start: "2099-02-01", end: "2099-02-28" });
    expect(h.values.get("artifacts")).toEqual(expect.arrayContaining(before));
    expect(await h.session.getStatus()).toMatchObject({
      phase: "success",
      publicationStatus: "persisted",
    });
    const read = await readTerminal(h.bucket, "smbc-direct", resumed.progress.runId!);
    if (read.outcome !== "found") throw new Error("missing synthetic terminal");
    expect(read.manifest.coverageStatus).toBe("complete");
    expect(read.manifest.requestedScope.endValue).toBe(end);
  });
}

test("a legacy current-day chunk waits until JST midnight before acquisition", async () => {
  setSystemTime(new Date("2099-03-01T01:00:00.000Z"));
  const h = await harness({
    runId: "synthetic-midnight",
    startedAt: "2099-03-01T00:00:00.000Z",
    from: "2099-03-01",
    to: "2099-03-01",
    completedChunks: 0,
    totalChunks: 1,
  });
  await h.session.finishAndStart();
  await h.session.alarm();
  expect(h.requested).toEqual([]);
  expect(h.alarms.at(-1)).toBe(Date.parse("2099-03-01T15:00:00.000Z"));
  expect((await readTerminal(h.bucket, "smbc-direct", "synthetic-midnight")).outcome).toBe(
    "missing",
  );
  setSystemTime(new Date("2099-03-01T15:00:00.000Z"));
  await h.session.alarm();
  expect(h.requested).toEqual([{ start: "2099-03-01", end: "2099-03-01" }]);
  const read = await readTerminal(h.bucket, "smbc-direct", "synthetic-midnight");
  if (read.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(read.manifest.coverageStatus).toBe("complete");
});

test.each([true, false])(
  "publishing an old open-day success never upgrades coverage regardless of logout (logoutSucceeded=%s)",
  async (logoutSucceeded) => {
    const manifest: BackfillManifest = {
      schemaVersion: "smbc-direct-backfill-worker-poc-v2",
      source: "smbc-direct",
      runId: "synthetic-old-success",
      startedAt: "2099-03-01T01:00:00.000Z",
      completedAt: "2099-03-01T01:10:00.000Z",
      status: "success",
      requestedRange: { start: "2099-03-01", end: "2099-03-01" },
      completedChunks: 1,
      totalChunks: 1,
      transactionCount: 0,
      artifacts: [],
      failureCodes: [],
      logoutSucceeded,
    };
    for (const now of ["2099-03-01T01:00:00.000Z", "2099-03-02T01:00:00.000Z"]) {
      setSystemTime(new Date(now));
      const plan = await buildSharedRunPlan({
        manifest,
        manifestBytes: manifestBytes(manifest),
        prefix: "synthetic",
        bytesByKey: new Map(),
        identity: { attemptId: "synthetic-attempt" },
      });
      expect(plan.run).toMatchObject({
        providerOutcome: "success",
        coverageStatus: "partial",
        units: [
          expect.objectContaining({
            coverageStatus: "partial",
            safeErrorCode: "coverage_day_not_finished",
          }),
        ],
      });
      expect(plan.run.safeErrorCode).toBeUndefined();
      expect(plan.run.reports).toEqual(
        logoutSucceeded
          ? []
          : [
              {
                reportRef: "logout",
                reportKind: "logout",
                scope: "run",
                outcome: "failed",
                safeErrorCode: "logout_failed",
              },
            ],
      );
    }
  },
);

test("saved open-day success exposes recovery through progress and the status API until a fresh backfill", async () => {
  setSystemTime(new Date("2099-03-02T01:00:00.000Z"));
  const h = await harness({
    phase: "success",
    runId: "synthetic-saved-open-day",
    startedAt: "2099-03-01T01:00:00.000Z",
    completedAt: "2099-03-01T01:10:00.000Z",
    from: "2099-03-01",
    to: "2099-03-01",
    completedChunks: 0,
    totalChunks: 1,
    logoutSucceeded: true,
  });
  const prefix = runPrefix("2099-03-01T01:00:00.000Z", "synthetic-saved-open-day");
  const range = { start: "2099-03-01", end: "2099-03-01" };
  h.values.set("artifacts", [
    await storeBytes({
      bucket: h.bucket as unknown as R2Bucket,
      key: `${prefix}/transactions/20990301-20990301.raw.json.sjis`,
      bytes: encoder.encode('{"rows":[]}'),
      mediaType: "application/json",
      artifact: { dataset: "transactions-raw", range },
    }),
    await storeJson({
      bucket: h.bucket as unknown as R2Bucket,
      key: `${prefix}/transactions/20990301-20990301.normalized.json`,
      value: { range, transactions: [] },
      artifact: { dataset: "transactions-normalized", range },
    }),
  ]);
  h.values.set("progress", {
    ...(await h.session.getStatus()),
    completedChunks: 1,
    artifactCount: 2,
    manifestKey: `${prefix}/manifest.json`,
  });

  const published = await h.session.publishStoredRun();
  const recovery = {
    phase: "success",
    publicationStatus: "persisted",
    publicationErrorCode: null,
    coverageStatus: "partial",
    coverageErrorCode: "coverage_day_not_finished",
  };
  expect(published).toMatchObject(recovery);
  expect(await h.session.getStatus()).toMatchObject(recovery);
  const fetchStatus = worker.fetch as unknown as (
    request: Request,
    env: object,
    ctx: object,
  ) => Promise<Response>;
  const response = await fetchStatus(
    new Request("https://collector.invalid/api/status"),
    { BACKFILL_SESSION: { getByName: () => h.session } },
    { access: { getIdentity: async () => ({ user_uuid: "synthetic-human" }) } },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ...recovery, waitingForHuman: true });
  const original = await readTerminal(h.bucket, "smbc-direct", "synthetic-saved-open-day");
  if (original.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(original.manifest).toMatchObject({
    providerOutcome: "success",
    coverageStatus: "partial",
    units: [
      expect.objectContaining({
        coverageStatus: "partial",
        safeErrorCode: "coverage_day_not_finished",
      }),
    ],
  });

  // A publication retry preserves the recovery reason; a fresh approved run clears it.
  expect(await h.session.publishStoredRun()).toMatchObject(recovery);
  h.values.set("challenge", h.challenge);
  const fresh = await h.session.finishAndStart();
  expect(fresh.progress).toMatchObject({
    phase: "running",
    coverageStatus: "unknown",
    coverageErrorCode: null,
  });
  await h.session.alarm();
  expect(await h.session.getStatus()).toMatchObject({
    phase: "success",
    coverageStatus: "complete",
    coverageErrorCode: null,
  });
  const unchanged = await readTerminal(h.bucket, "smbc-direct", "synthetic-saved-open-day");
  if (unchanged.outcome !== "found") throw new Error("missing synthetic terminal");
  expect(unchanged.terminalDigest).toBe(original.terminalDigest);
});
