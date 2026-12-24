import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  type TerminalUnit,
} from "../../../packages/collection/src/index";
import { capture, type Collection } from "./collection";
import { artifactKey, unitKey } from "./targets";

export interface SmartExRun extends Collection {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
}

export const SMART_EX_SOURCE = "smart-ex";
export const SMART_EX_PRODUCER = "collector-smart-ex";

export async function smartExRunPlan(input: SmartExRun): Promise<PersistRunPlan> {
  const units: TerminalUnit[] = [];
  const artifacts = [];
  for (const result of input.results) {
    const { target } = result;
    const key = unitKey(target);
    let firstPageOnly = false;
    if ("body" in result) {
      const value = JSON.parse(result.body) as { pagerItems?: number };
      if (capture(target, value) !== result.body) throw new Error("noncanonical-smart-ex-capture");
      // Only the first page of a month is read, and no second one was ever seen.
      firstPageOnly = (value.pagerItems ?? 0) > 1;
      const bytes = new TextEncoder().encode(result.body);
      artifacts.push({
        artifactKey: artifactKey(target),
        unitKey: key,
        mediaType: "application/json",
        role: "sanitized_provider_capture",
        sha256: await sha256Hex(bytes),
        byteSize: bytes.byteLength,
        body: { kind: "bytes" as const, bytes },
      });
    }
    units.push({
      unitKey: key,
      unitKind: "container",
      artifactCount: "body" in result ? 1 : 0,
      coverageStatus: !("body" in result) ? "unknown" : firstPageOnly ? "partial" : "complete",
      ...("error" in result ? { safeErrorCode: result.error } : {}),
    });
  }
  if (units.length === 0) throw new Error("missing-smart-ex-scope");
  const failed = artifacts.length === 0;
  const partial = artifacts.length < units.length;
  const complete = units.every((unit) => unit.coverageStatus === "complete");
  const providerOutcome = failed ? "failed" : partial ? "partial" : "success";
  // The first failure is why the run stopped, or why its first scope is missing.
  const firstFailure = units.find((unit) => unit.safeErrorCode)?.safeErrorCode;
  return {
    run: {
      source: SMART_EX_SOURCE,
      producer: SMART_EX_PRODUCER,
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
      providerOutcome,
      coverageStatus: failed ? "unknown" : complete ? "complete" : "partial",
      persistenceComplete: true,
      ...(firstFailure ? { safeErrorCode: firstFailure } : {}),
      units,
      ranges: [],
      reports: [
        ...units.map((unit) => ({
          reportRef: unit.unitKey.replace(":", ".") + "-terminal",
          reportKind: "terminal",
          scope: "unit" as const,
          unitKey: unit.unitKey,
          outcome: unit.artifactCount ? ("success" as const) : ("failed" as const),
          ...(unit.safeErrorCode ? { safeErrorCode: unit.safeErrorCode } : {}),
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
        { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: providerOutcome },
      ],
      transformations: artifacts.map((artifact) => ({
        transformationId: "sanitize-" + artifact.unitKey,
        stepKind: "redacted",
        transformerId: SMART_EX_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}

export async function persistSmartExRun(bucket: R2BucketLike, input: SmartExRun) {
  return persistRun(bucket, await smartExRunPlan(input));
}
