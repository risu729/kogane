import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  usageCheckReport,
} from "../../../packages/collection/src/index";
import { capture, type Collection } from "./collection";
import { captureMonth, historyArtifact, historyUnit } from "./history";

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
  const { result, history } = input;
  if ("body" in result && capture(JSON.parse(result.body)) !== result.body)
    throw new Error("noncanonical-wester-capture");
  for (const row of history)
    if ("body" in row && captureMonth(row.month, JSON.parse(row.body).rows) !== row.body)
      throw new Error("noncanonical-wester-capture");
  const inquiries = [
    { ...result, unitKey: UNIT, artifactKey: ARTIFACT },
    ...history.map(({ month, ...row }) => ({
      ...row,
      unitKey: historyUnit(month),
      artifactKey: historyArtifact(month),
    })),
  ];
  const artifacts = [];
  for (const inquiry of inquiries) {
    if (!("body" in inquiry)) continue;
    const bytes = new TextEncoder().encode(inquiry.body);
    artifacts.push({
      artifactKey: inquiry.artifactKey,
      unitKey: inquiry.unitKey,
      mediaType: "application/json",
      role: "sanitized_provider_capture",
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      body: { kind: "bytes" as const, bytes },
    });
  }
  const units = inquiries.map((inquiry) => {
    const unit = { unitKey: inquiry.unitKey, unitKind: "container" as const };
    return "error" in inquiry
      ? {
          ...unit,
          artifactCount: 0,
          coverageStatus: "unknown" as const,
          safeErrorCode: inquiry.error,
        }
      : { ...unit, artifactCount: 1, coverageStatus: "complete" as const };
  });
  // The balance comes first, so its reason is the run's when both failed.
  const reason = inquiries.find((inquiry) => "error" in inquiry)?.error;
  const outcome = !reason ? "success" : artifacts.length ? "partial" : "failed";
  // The reader accepts only an explicit zero for limited points.
  const limited =
    "body" in result ? "unused" : result.error === "limited-points" ? "in_use" : "unreadable";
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
        unitKeys: units.map((unit) => unit.unitKey),
      },
      providerOutcome: outcome,
      coverageStatus:
        outcome === "success" ? "complete" : outcome === "partial" ? "partial" : "unknown",
      persistenceComplete: true,
      ...(reason ? { safeErrorCode: reason } : {}),
      units,
      ranges: [],
      reports: [
        ...units.map((unit) => ({
          reportRef: unit.unitKey.replace(":", ".") + "-terminal",
          reportKind: "terminal",
          scope: "unit" as const,
          unitKey: unit.unitKey,
          outcome: "safeErrorCode" in unit ? ("failed" as const) : ("success" as const),
          ...("safeErrorCode" in unit ? { safeErrorCode: unit.safeErrorCode } : {}),
        })),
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
