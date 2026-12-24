import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  usageCheckReport,
} from "../../../packages/collection/src/index";
import { capture, type Collection } from "./collection";

export interface WesterPointsRun extends Collection {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
}

export const WESTER_POINTS_SOURCE = "wester-points";
export const WESTER_POINTS_PRODUCER = "collector-wester-points";
const UNIT = "points-balance";
const ARTIFACT = "points-balance.json";

export async function westerPointsRunPlan(input: WesterPointsRun): Promise<PersistRunPlan> {
  const { result } = input;
  const artifacts = [];
  if ("body" in result) {
    if (capture(JSON.parse(result.body)) !== result.body)
      throw new Error("noncanonical-wester-capture");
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
  // The reader accepts only an explicit zero for limited points.
  const limited =
    "body" in result ? "unused" : result.error === "limited-points" ? "in_use" : "unreadable";
  const coverageStatus = "error" in result ? "unknown" : "complete";
  return {
    run: {
      source: WESTER_POINTS_SOURCE,
      producer: WESTER_POINTS_PRODUCER,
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
        usageCheckReport("limited-points", limited),
        { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome },
      ],
      transformations: artifacts.map((artifact) => ({
        transformationId: "sanitize-" + artifact.unitKey,
        stepKind: "redacted",
        transformerId: WESTER_POINTS_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}

export async function persistWesterPointsRun(bucket: R2BucketLike, input: WesterPointsRun) {
  return persistRun(bucket, await westerPointsRunPlan(input));
}
