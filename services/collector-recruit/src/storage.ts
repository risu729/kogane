import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
} from "../../../packages/collection/src/index";
import { capture, type Collection } from "./collection";
import { INQUIRIES, type Source } from "./inquiry";

export type RecruitRun = Collection & {
  source: Source;
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
};

export async function recruitRunPlan(input: RecruitRun): Promise<PersistRunPlan> {
  const { identity, unitKey, artifactKey } = INQUIRIES[input.source];
  const artifacts = [];
  if ("body" in input) {
    if (capture(input.source, JSON.parse(input.body)) !== input.body)
      throw new Error("noncanonical-recruit-capture");
    const bytes = new TextEncoder().encode(input.body);
    artifacts.push({
      artifactKey,
      unitKey,
      mediaType: "application/json",
      role: "sanitized_provider_capture",
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      body: { kind: "bytes" as const, bytes },
    });
  }
  const failure = "error" in input ? { safeErrorCode: input.error } : {};
  const outcome = "error" in input ? ("failed" as const) : ("success" as const);
  const coverageStatus = "error" in input ? ("unknown" as const) : ("complete" as const);
  return {
    run: {
      ...identity,
      producerVersion: input.version,
      runId: input.runId,
      attemptId: input.runId,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      requestedScope: {
        scopeKind: "unspecified",
        startValue: null,
        endValue: null,
        unitKeys: [unitKey],
      },
      providerOutcome: outcome,
      coverageStatus,
      persistenceComplete: true,
      ...failure,
      units: [
        {
          unitKey,
          unitKind: "container",
          artifactCount: artifacts.length,
          coverageStatus,
          ...failure,
        },
      ],
      ranges: [],
      reports: [
        {
          reportRef: unitKey + "-terminal",
          reportKind: "terminal",
          scope: "unit",
          unitKey,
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
        { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome },
      ],
      transformations: artifacts.map((artifact) => ({
        transformationId: "sanitize-" + unitKey,
        stepKind: "redacted",
        transformerId: identity.producer,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}
export async function persistRecruitRun(bucket: R2BucketLike, input: RecruitRun) {
  return persistRun(bucket, await recruitRunPlan(input));
}
