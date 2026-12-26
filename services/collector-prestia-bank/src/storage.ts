import {
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
} from "../../../packages/collection/src/index";
import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import {
  parsePrestiaBankBalancePage,
  sanitizePrestiaBankPage,
} from "../../../packages/parsers/src/parsers/prestia-bank-html";
import {
  parsePrestiaBankActivityDocument,
  prestiaActivityArtifactKey,
  prestiaActivityUnitKey,
} from "../../../packages/parsers/src/parsers/prestia-bank-activity";
import type { PrestiaActivityResult, PrestiaActivityErrorCode } from "./client";
import { isPdf, type PrestiaStatement, type PrestiaStatementErrorCode } from "./statements";
export interface PrestiaBankRun {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
  /** The login could not be read, so nothing was asked of the bank (ADR 0160). */
  loginError?: LoginReadCode;
  body?: string;
  signoffFailed?: boolean;
  /** One entry per savings account; absent on a failed run. */
  activity?: readonly PrestiaActivityResult[];
  /** The balance page's account links could not be read. */
  activityError?: PrestiaActivityErrorCode;
  /** Statement PDFs read this run, kept byte for byte (#1253). */
  statements?: readonly PrestiaStatement[];
  /** The statement walk stopped early; the PDFs read before it stay. */
  statementError?: PrestiaStatementErrorCode;
}
/** Unit of a run whose account links could not be read, so no account unit exists. */
const ACTIVITY_ACCOUNTS_UNIT = "deposit-activity:accounts";
/** Unit of a statement walk that stopped early; each PDF is its own unit. */
const STATEMENTS_UNIT = "statements";
const ISSUE_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/u;
export const PRESTIA_BANK_SOURCE = "prestia-bank";
export const PRESTIA_BANK_PRODUCER = "collector-prestia-bank";
export async function prestiaBankRunPlan(input: PrestiaBankRun): Promise<PersistRunPlan> {
  const success = input.body !== undefined;
  const failure = input.loginError ?? "collection-failed";
  if (success && (!input.body || sanitizePrestiaBankPage(input.body) !== input.body))
    throw new Error("unsafe-collection-artifact");
  if (input.body !== undefined) parsePrestiaBankBalancePage(input.body);
  const bytes = success ? new TextEncoder().encode(input.body) : undefined;
  const balanceArtifacts = bytes
    ? [
        {
          artifactKey: "balance.html",
          unitKey: "balance-summary",
          sha256: await sha256Hex(bytes),
          byteSize: bytes.byteLength,
          mediaType: "text/html",
          role: "sanitized_provider_capture",
          body: { kind: "bytes" as const, bytes },
        },
      ]
    : [];
  const activity = success ? (input.activity ?? []) : [];
  const unitKeys = new Set<string>();
  const activityUnits = [];
  const activityArtifacts = [];
  for (const entry of activity) {
    const unitKey = prestiaActivityUnitKey(entry.accountNumber, entry.currency);
    if (unitKeys.has(unitKey)) throw new Error("duplicate-activity-unit");
    unitKeys.add(unitKey);
    if (entry.body !== undefined) {
      // Only a capture that re-renders byte-for-byte is stored.
      const capture = parsePrestiaBankActivityDocument(entry.body);
      if (capture.accountNumber !== entry.accountNumber || capture.currency !== entry.currency)
        throw new Error("unsafe-collection-artifact");
      const activityBytes = new TextEncoder().encode(entry.body);
      activityArtifacts.push({
        artifactKey: prestiaActivityArtifactKey(entry.accountNumber, entry.currency),
        unitKey,
        sha256: await sha256Hex(activityBytes),
        byteSize: activityBytes.byteLength,
        mediaType: "text/html",
        role: "sanitized_provider_capture",
        body: { kind: "bytes" as const, bytes: activityBytes },
      });
    }
    activityUnits.push({
      unitKey,
      unitKind: "account",
      artifactCount: entry.body === undefined ? 0 : 1,
      coverageStatus: entry.body === undefined ? ("unknown" as const) : ("complete" as const),
      ...(entry.body === undefined
        ? { safeErrorCode: entry.errorCode ?? "activity-page-unknown" }
        : {}),
    });
  }
  if (success && input.activityError) {
    activityUnits.push({
      unitKey: ACTIVITY_ACCOUNTS_UNIT,
      unitKind: "container",
      artifactCount: 0,
      coverageStatus: "unknown" as const,
      safeErrorCode: input.activityError,
    });
  }
  // Statement PDFs are kept unchanged, with no step (#1253); the parser
  // `prestia-bank-statement` reads the bank's own bytes.
  const statements = success ? (input.statements ?? []) : [];
  const statementUnits = [];
  const statementArtifacts = [];
  for (const statement of statements) {
    const unitKey = `statement:${statement.issueMonth}`;
    if (!ISSUE_MONTH.test(statement.issueMonth) || !isPdf(statement.bytes))
      throw new Error("unsafe-collection-artifact");
    if (unitKeys.has(unitKey)) throw new Error("duplicate-statement-unit");
    unitKeys.add(unitKey);
    statementArtifacts.push({
      artifactKey: `statement/${statement.issueMonth}.pdf`,
      unitKey,
      sha256: await sha256Hex(statement.bytes),
      byteSize: statement.bytes.byteLength,
      mediaType: "application/pdf",
      role: "provider_export",
      body: { kind: "bytes" as const, bytes: statement.bytes },
    });
    statementUnits.push({
      unitKey,
      unitKind: "document",
      artifactCount: 1,
      coverageStatus: "complete" as const,
    });
  }
  if (success && input.statementError) {
    statementUnits.push({
      unitKey: STATEMENTS_UNIT,
      unitKind: "container",
      artifactCount: 0,
      coverageStatus: "unknown" as const,
      safeErrorCode: input.statementError,
    });
  }
  const artifacts = [...balanceArtifacts, ...activityArtifacts, ...statementArtifacts];
  // Each account's activity and each statement is an independent unit: a
  // failed one leaves the balance and the rest publishable (unit scope, CORE 0121).
  const activityPartial = activityUnits.some((unit) => unit.coverageStatus !== "complete");
  const partial =
    activityPartial || statementUnits.some((unit) => unit.coverageStatus !== "complete");
  const providerOutcome = !success ? "failed" : partial ? "partial" : "success";
  const units = [
    {
      unitKey: "balance-summary",
      unitKind: "container",
      artifactCount: balanceArtifacts.length,
      coverageStatus: success ? ("complete" as const) : ("unknown" as const),
      ...(!success ? { safeErrorCode: failure } : {}),
    },
    ...activityUnits,
    ...statementUnits,
  ];
  return {
    run: {
      source: PRESTIA_BANK_SOURCE,
      producer: PRESTIA_BANK_PRODUCER,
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
      coverageStatus: !success ? "unknown" : partial ? "partial" : "complete",
      persistenceComplete: true,
      ...(!success
        ? { safeErrorCode: failure }
        : partial
          ? { safeErrorCode: activityPartial ? "activity-incomplete" : "statement-incomplete" }
          : {}),
      units,
      ranges: [],
      reports: [
        ...(success
          ? units.map((unit) => ({
              // Refs allow no ':'; unit keys are `deposit-activity:<acct>:<CCY>`.
              reportRef: `${unit.unitKey.replaceAll(":", ".")}-terminal`,
              reportKind: "terminal",
              scope: "unit" as const,
              unitKey: unit.unitKey,
              outcome:
                unit.coverageStatus === "complete" ? ("success" as const) : ("failed" as const),
              ...(unit.safeErrorCode ? { safeErrorCode: unit.safeErrorCode } : {}),
            }))
          : []),
        ...(input.signoffFailed === true
          ? [
              {
                reportRef: "logout",
                reportKind: "logout",
                scope: "run" as const,
                outcome: "failed" as const,
                safeErrorCode: "logout_failed",
              },
            ]
          : []),
        {
          reportRef: "terminal",
          reportKind: "terminal",
          scope: "run",
          outcome: providerOutcome,
        },
      ],
      transformations: [...balanceArtifacts, ...activityArtifacts].map((a) => ({
        transformationId:
          a.unitKey === "balance-summary" ? "sanitize-balance" : `sanitize-${a.unitKey}`,
        stepKind: "redacted",
        transformerId: PRESTIA_BANK_PRODUCER,
        transformerVersion: input.version,
        inputArtifactKeys: [],
        outputArtifactKey: a.artifactKey,
      })),
    },
    artifacts,
  };
}
export async function persistPrestiaBankRun(bucket: R2BucketLike, input: PrestiaBankRun) {
  return persistRun(bucket, await prestiaBankRunPlan(input));
}
