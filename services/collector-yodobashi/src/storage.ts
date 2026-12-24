import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
} from "../../../packages/collection/src/index";
import {
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/usage-check";
import { capture, type Collection, type History } from "./collection";

export const YODOBASHI_SOURCE = "yodobashi";
export const YODOBASHI_PRODUCER = "collector-yodobashi";
const UNIT = "balance";
const ARTIFACT = "balance.json";

/** What a run says about the point history, which nothing collects yet (ADR 0152). */
const HISTORY_USE: Record<History, UsageCheckResult> = {
  empty: "unused",
  activity: "in_use",
  "sign-in-required": "unreadable",
  unknown: "unreadable",
  "not-attempted": "unreadable",
};

export interface YodobashiRun extends Collection {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
}

export async function yodobashiRunPlan(input: YodobashiRun): Promise<PersistRunPlan> {
  const { balance, history } = input;
  const body = "body" in balance ? balance.body : null;
  const error = "error" in balance ? { safeErrorCode: balance.error } : {};
  if (body !== null && capture(JSON.parse(body)) !== body)
    throw new Error("noncanonical-yodobashi-capture");
  const bytes = body === null ? null : new TextEncoder().encode(body);
  const outcome = bytes ? "success" : "failed";
  const coverage = bytes ? "complete" : "unknown";
  return {
    run: {
      source: YODOBASHI_SOURCE,
      producer: YODOBASHI_PRODUCER,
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
      coverageStatus: coverage,
      persistenceComplete: true,
      ...(bytes ? {} : { safeErrorCode: "collection-failed" }),
      units: [
        {
          unitKey: UNIT,
          unitKind: "container",
          artifactCount: bytes ? 1 : 0,
          coverageStatus: coverage,
          ...error,
        },
      ],
      ranges: [],
      reports: [
        {
          reportRef: "balance-terminal",
          reportKind: "terminal",
          scope: "unit",
          unitKey: UNIT,
          outcome,
          ...error,
        },
        usageCheckReport("point-history", HISTORY_USE[history]),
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
      transformations: bytes
        ? [
            {
              transformationId: "sanitize-balance",
              stepKind: "redacted",
              transformerId: YODOBASHI_PRODUCER,
              transformerVersion: input.version,
              inputArtifactKeys: [],
              outputArtifactKey: ARTIFACT,
            },
          ]
        : [],
    },
    artifacts: bytes
      ? [
          {
            artifactKey: ARTIFACT,
            unitKey: UNIT,
            mediaType: "application/json",
            role: "sanitized_provider_capture",
            sha256: await sha256Hex(bytes),
            byteSize: bytes.byteLength,
            body: { kind: "bytes", bytes },
          },
        ]
      : [],
  };
}

export async function persistYodobashiRun(bucket: R2BucketLike, input: YodobashiRun) {
  return persistRun(bucket, await yodobashiRunPlan(input));
}
