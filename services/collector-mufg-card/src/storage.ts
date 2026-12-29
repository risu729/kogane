import {
  persistRun,
  sha256Hex,
  usageCheckReport,
  type PersistRunPlan,
  type R2BucketLike,
  type TerminalUnit,
} from "../../../packages/collection/src/index";
import {
  captureMonth,
  captureOverview,
  type Captured,
  type CardResult,
  type Collection,
  type Failure,
} from "./collection";

export interface MufgCardRun {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
  /** The card's result, or why no login could be tried: then there is no card to name. */
  outcome: Collection | { error: Failure };
}

export const MUFG_CARD_SOURCE = "mufg-card";
export const MUFG_CARD_PRODUCER = "collector-mufg-card";

interface Entry {
  unitKey: string;
  artifactKey: string;
  result: Captured;
  /** Throws unless the body is exactly what the capture made. */
  check(body: string): void;
}

function same(actual: string, body: string) {
  if (actual !== body) throw new Error("noncanonical-mufg-card-capture");
}

function entries(card: CardResult): Entry[] {
  return [
    {
      unitKey: "overview:" + card.card,
      artifactKey: "overview/" + card.card + ".json",
      result: card.overview,
      check: (body) => same(captureOverview(card.card, JSON.parse(body)), body),
    },
    ...(card.listError
      ? [
          {
            unitKey: "confirmed:" + card.card,
            artifactKey: "",
            result: { error: card.listError },
            check() {},
          },
        ]
      : []),
    ...(
      [
        ["confirmed", card.months],
        ["unconfirmed", card.unconfirmed],
      ] as const
    ).flatMap(([state, months]) =>
      months.map(({ month, result }) => ({
        unitKey: state + ":" + card.card + ":" + month,
        artifactKey: state + "/" + card.card + "/" + month + ".json",
        result,
        check: (body: string) =>
          same(captureMonth(state, card.card, month, JSON.parse(body)), body),
      })),
    ),
  ];
}

export async function mufgCardRunPlan(input: MufgCardRun): Promise<PersistRunPlan> {
  const { outcome } = input;
  const read = "card" in outcome ? outcome : null;
  const all: Entry[] =
    "card" in outcome
      ? entries(outcome.card)
      : [{ unitKey: "connections", artifactKey: "", result: outcome, check() {} }];
  const units: TerminalUnit[] = [];
  const artifacts = [];
  for (const { unitKey, artifactKey, result, check } of all) {
    if ("body" in result) {
      check(result.body);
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
    units.push({
      unitKey,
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
      source: MUFG_CARD_SOURCE,
      producer: MUFG_CARD_PRODUCER,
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
          reportRef: unit.unitKey.replaceAll(":", ".") + "-terminal",
          reportKind: "terminal",
          scope: "unit" as const,
          unitKey: unit.unitKey,
          outcome: unit.artifactCount ? ("success" as const) : ("failed" as const),
          ...(unit.safeErrorCode ? { safeErrorCode: unit.safeErrorCode } : {}),
        })),
        ...(read ? [read.card] : []).flatMap(({ card, checks }) => [
          usageCheckReport("other-payment-method", checks.otherMethods, card),
          usageCheckReport("revolving-plan", checks.revolving, card),
          usageCheckReport("unread-usage", checks.unread, card),
        ]),
        ...(read?.closeFailed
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
        transformerId: MUFG_CARD_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.artifactKey,
      })),
    },
    artifacts,
  };
}

export async function persistMufgCardRun(bucket: R2BucketLike, input: MufgCardRun) {
  return persistRun(bucket, await mufgCardRunPlan(input));
}
