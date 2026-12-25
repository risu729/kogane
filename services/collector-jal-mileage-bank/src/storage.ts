import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import { activityArtifact, activityUnit, captureMonth } from "./activity";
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
  const { result, activity } = input;
  if ("body" in result && capture(JSON.parse(result.body)).body !== result.body)
    throw new Error("noncanonical-jmb-capture");
  for (const row of activity)
    if ("body" in row && captureMonth(JSON.parse(row.body)) !== row.body)
      throw new Error("noncanonical-jmb-capture");
  const inquiries = [
    { ...result, unitKey: UNIT, artifactKey: ARTIFACT },
    ...activity.map(({ month, ...row }) => ({
      ...row,
      unitKey: activityUnit(month),
      artifactKey: activityArtifact(month),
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
  const errors = inquiries.flatMap((inquiry) => ("error" in inquiry ? [inquiry.error] : []));
  const outcome = errors.length === 0 ? "success" : artifacts.length ? "partial" : "failed";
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
        unitKeys: units.map((unit) => unit.unitKey),
      },
      providerOutcome: outcome,
      coverageStatus:
        outcome === "success" ? "complete" : outcome === "partial" ? "partial" : "unknown",
      persistenceComplete: true,
      ...(errors[0] ? { safeErrorCode: errors[0] } : {}),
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
