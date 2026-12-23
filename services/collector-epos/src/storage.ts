import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  type TerminalUnit,
} from "../../../packages/collection/src/index";
import { capture, type Collection } from "./collection";
import { requestedTargets, type Target } from "./inquiry";

export interface EposRun extends Collection {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
}

export function unitKey(target: Target): string {
  return target.dataset === "monthly-usage" ? "usage:" + target.month : target.dataset;
}

export function artifactKey(target: Target): string {
  return (target.dataset === "monthly-usage" ? "usage/" + target.month : target.dataset) + ".json";
}

export const EPOS_SOURCE = "epos";
export const EPOS_PRODUCER = "collector-epos";

export async function eposRunPlan(input: EposRun): Promise<PersistRunPlan> {
  const wanted = requestedTargets(input.startedAt);
  if (input.results.length !== wanted.length) throw new Error("missing-epos-scope");
  const units: TerminalUnit[] = [];
  const artifacts = [];
  for (const [index, target] of wanted.entries()) {
    const result = input.results[index]!;
    const key = unitKey(target);
    if (key !== unitKey(result.target)) throw new Error("unexpected-epos-scope");
    if ("body" in result) {
      if (capture(target, JSON.parse(result.body)) !== result.body)
        throw new Error("noncanonical-epos-capture");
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
      coverageStatus: "body" in result ? "complete" : "unknown",
      ...("error" in result ? { safeErrorCode: result.error } : {}),
    });
  }
  const failed = artifacts.length === 0;
  const partial = artifacts.length < units.length;
  const providerOutcome = failed ? "failed" : partial ? "partial" : "success";
  return {
    run: {
      source: EPOS_SOURCE,
      producer: EPOS_PRODUCER,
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
      coverageStatus: failed ? "unknown" : partial ? "partial" : "complete",
      persistenceComplete: true,
      ...(partial ? { safeErrorCode: failed ? "collection-failed" : "inquiry-incomplete" } : {}),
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
        transformerId: EPOS_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}
export async function persistEposRun(bucket: R2BucketLike, input: EposRun) {
  return persistRun(bucket, await eposRunPlan(input));
}
