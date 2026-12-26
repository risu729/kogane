import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import type { Collection, Result } from "./collection";

export interface SumishinSbiBankRun extends Collection {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
}

export const SUMISHIN_SBI_BANK_SOURCE = "sumishin-sbi-bank";
export const SUMISHIN_SBI_BANK_PRODUCER = "collector-sumishin-sbi-bank";

const isTerm = (place: string) => /^(?:yen|other)(?:Term|Structure)DepositBalData$/u.test(place);

const paramsOf = (result: Result): Record<string, unknown> =>
  "body" in result ? JSON.parse(result.body).params : {};

/** One total above zero is enough; `unused` needs every one of them to be zero. */
function amounts(values: unknown[]): UsageCheckResult {
  const numbers = values.filter(
    (value): value is string => typeof value === "string" && /^\d[\d,]*$/u.test(value),
  );
  if (numbers.some((value) => /[1-9]/u.test(value))) return "in_use";
  return numbers.length === values.length ? "unused" : "unreadable";
}

const list = (value: unknown): UsageCheckResult =>
  !Array.isArray(value) ? "unreadable" : value.length > 0 ? "in_use" : "unused";

/** A purchase is a row `デビット` and six digits; the wording is known from the
 * bank's help pages only. A month is stored only with rows its reader accepts. */
function debitCard(activity: Collection["activity"]): UsageCheckResult {
  const used = activity.some((month) => {
    const rows = (paramsOf(month).sbji020201Tr01 ?? []) as { sumry: string }[];
    return rows.some(({ sumry }) => /^\s*デビット/u.test(sumry.normalize("NFKC")));
  });
  if (used) return "in_use";
  return activity.every((month) => "body" in month) ? "unused" : "unreadable";
}

/** Whether the pages show something that no parser reads. */
function usageChecks({ unread, activity, points }: Collection) {
  const product = (term: boolean): UsageCheckResult =>
    !unread ? "unreadable" : unread.some((place) => isTerm(place) === term) ? "in_use" : "unused";
  const point = paramsOf(points);
  return [
    usageCheckReport("debit-card", debitCard(activity)),
    usageCheckReport("other-balance", product(false)),
    usageCheckReport(
      "point-balance",
      amounts([point.totalPoint, point.usuallyPointBalance, point.limitPointBalance]),
    ),
    usageCheckReport("point-expiry", list(point.expirationBalanceInfo)),
    usageCheckReport("point-history", list(point.pointDetailInfo)),
    usageCheckReport("term-deposit", product(true)),
  ];
}

export async function sumishinSbiBankRunPlan(input: SumishinSbiBankRun): Promise<PersistRunPlan> {
  const inquiries = [
    { result: input.balance, unitKey: "balance", artifactKey: "balance.json" },
    ...input.activity.map(({ month, ...result }) => ({
      result,
      unitKey: `activity:JPY:${month}`,
      artifactKey: `activity/JPY/${month}.json`,
    })),
    { result: input.points, unitKey: "points", artifactKey: "points.json" },
  ];
  const artifacts = [];
  for (const { result, unitKey, artifactKey } of inquiries) {
    if (!("body" in result)) continue;
    const bytes = new TextEncoder().encode(result.body);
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
  const units = inquiries.map(({ result, unitKey }) => {
    const unit = { unitKey, unitKind: "container" as const };
    return "error" in result
      ? {
          ...unit,
          artifactCount: 0,
          coverageStatus: "unknown" as const,
          safeErrorCode: result.error,
        }
      : { ...unit, artifactCount: 1, coverageStatus: "complete" as const };
  });
  const errors = inquiries.flatMap(({ result }) => ("error" in result ? [result.error] : []));
  const outcome = errors.length === 0 ? "success" : artifacts.length ? "partial" : "failed";
  return {
    run: {
      source: SUMISHIN_SBI_BANK_SOURCE,
      producer: SUMISHIN_SBI_BANK_PRODUCER,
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
          reportRef: unit.unitKey.replaceAll(":", ".") + "-terminal",
          reportKind: "terminal",
          scope: "unit" as const,
          unitKey: unit.unitKey,
          outcome: "safeErrorCode" in unit ? ("failed" as const) : ("success" as const),
          ...("safeErrorCode" in unit ? { safeErrorCode: unit.safeErrorCode } : {}),
        })),
        ...usageChecks(input),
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
        transformerId: SUMISHIN_SBI_BANK_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}

export async function persistSumishinSbiBankRun(bucket: R2BucketLike, input: SumishinSbiBankRun) {
  return persistRun(bucket, await sumishinSbiBankRunPlan(input));
}
