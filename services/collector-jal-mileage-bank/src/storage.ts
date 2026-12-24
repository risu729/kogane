import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import { capture, type Collection, type Result } from "./collection";

export interface JalMileageBankRun extends Collection {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
}

export const JAL_MILEAGE_BANK_SOURCE = "jal-mileage-bank";
export const JAL_MILEAGE_BANK_PRODUCER = "collector-jal-mileage-bank";
const UNIT = "miles-balance";
const ARTIFACT = "miles-balance.json";

/** Whether the page shows miles with an expiry date, which nothing reads yet:
 * a dated bucket above zero does, and only the observed sentence denies it. */
function expiringMiles(result: Result): UsageCheckResult {
  if ("error" in result) return "unreadable";
  if (result.expiryDisplay === "none-displayed") return "unused";
  const { expiry } = JSON.parse(result.body) as { expiry: { buckets: string[][] } };
  return expiry.buckets.some(([, amount]) => /^[1-9][\d,]*$/u.test(amount!))
    ? "in_use"
    : "unreadable";
}

export async function jalMileageBankRunPlan(input: JalMileageBankRun): Promise<PersistRunPlan> {
  const { result } = input;
  const artifacts = [];
  if ("body" in result) {
    if (capture(JSON.parse(result.body)).body !== result.body)
      throw new Error("noncanonical-jmb-capture");
    const bytes = new TextEncoder().encode(result.body);
    artifacts.push({
      artifactKey: ARTIFACT,
      unitKey: UNIT,
      mediaType: "application/json",
      role: "sanitized_provider_capture",
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      body: { kind: "bytes" as const, bytes },
    });
  }
  // One unit is the whole run, so the run carries the unit's own reason.
  const failure = "error" in result ? { safeErrorCode: result.error } : {};
  const outcome = "error" in result ? "failed" : "success";
  const coverageStatus = "error" in result ? "unknown" : "complete";
  return {
    run: {
      source: JAL_MILEAGE_BANK_SOURCE,
      producer: JAL_MILEAGE_BANK_PRODUCER,
      producerVersion: input.version,
      runId: input.runId,
      attemptId: input.runId,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      requestedScope: {
        scopeKind: "unspecified",
        startValue: null,
        endValue: null,
        unitKeys: [UNIT],
      },
      providerOutcome: outcome,
      coverageStatus,
      persistenceComplete: true,
      ...failure,
      units: [
        {
          unitKey: UNIT,
          unitKind: "container",
          artifactCount: artifacts.length,
          coverageStatus,
          ...failure,
        },
      ],
      ranges: [],
      reports: [
        {
          reportRef: UNIT + "-terminal",
          reportKind: "terminal",
          scope: "unit",
          unitKey: UNIT,
          outcome,
          ...failure,
        },
        usageCheckReport("expiring-miles", expiringMiles(result)),
        ...(input.closeFailed
          ? [
              {
                reportRef: "browser-close",
                reportKind: "browser-close",
                scope: "run" as const,
                outcome: "failed" as const,
                safeErrorCode: "browser-close-failed",
              },
            ]
          : []),
        { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome },
      ],
      transformations: artifacts.map((artifact) => ({
        transformationId: "sanitize-" + artifact.unitKey,
        stepKind: "redacted",
        transformerId: JAL_MILEAGE_BANK_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}

export async function persistJalMileageBankRun(bucket: R2BucketLike, input: JalMileageBankRun) {
  return persistRun(bucket, await jalMileageBankRunPlan(input));
}
