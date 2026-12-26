import {
  usageCheckReport,
  persistRun,
  sha256Hex,
  type PersistRunPlan,
  type R2BucketLike,
  type TerminalUnit,
} from "../../../packages/collection/src/index";
import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { sanitizeMizuhoPage } from "../../../packages/parsers/src/parsers/mizuho-html";
import { MIZUHO_CLIENT_ERROR_CODES, MIZUHO_PARSE_ERROR_CODES, type MizuhoArtifact } from "./client";

/** The terminal's source (the collector id) and its producer, `collector-<collector id>` (ADR 0014). */
export const MIZUHO_SOURCE = "mizuho-bank";
export const MIZUHO_PRODUCER = "collector-mizuho-bank";

export interface MizuhoRun {
  runId: string;
  startedAt: string;
  completedAt: string;
  version: string;
  artifacts: readonly MizuhoArtifact[];
  failedUnits: readonly string[];
  /** The closed code that stopped each failed unit; a unit without one keeps the generic code. */
  failedUnitCodes?: Readonly<Record<string, string>>;
  /** The closed code that failed the whole run (login or the account list). */
  failureCode?: string;
  /** The login could not be read, so nothing was asked of the bank (ADR 0160). */
  loginError?: LoginReadCode;
  /** Incomplete coverage; actual acquisition failures are separately listed. */
  partial: boolean;
  failed: boolean;
  /**
   * Cards of a kind Kogane does not collect on the account list; absent when
   * no list was read.
   */
  otherAccountCount?: number;
}

const CLOSED_CODES = new Set<string>([
  ...MIZUHO_CLIENT_ERROR_CODES,
  ...MIZUHO_PARSE_ERROR_CODES,
  "account-limit",
]);

/**
 * A code the terminal may carry: one of the collector's closed codes, else the
 * generic one. It is what the collection-quality read shows for the unit, so
 * a failure is named without the Worker logs.
 */
function closedCode(code: string | undefined, generic: string): string {
  return code !== undefined && CLOSED_CODES.has(code) ? code : generic;
}

/** `ordinary/<branch>-<account>/statement/<from>-<to>.<kind>` (ADR 0136). */
const STATEMENT_KEY = /^ordinary\/(\d{3})-(\d{7})\/statement\/(\d{8})-(\d{8})\.(csv|pdf)$/u;
const PDF_PREFIX = new TextEncoder().encode("%PDF-");
/** `支店名,` in Shift_JIS, the observed CSV's first bytes. */
const CSV_PREFIX = new Uint8Array([0x8e, 0x78, 0x93, 0x58, 0x96, 0xbc, 0x2c]);
function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

/**
 * Retain validated, sanitized provider DOM, and the bank's statement files
 * unchanged (ADR 0136); the terminal is written last.
 */
export async function mizuhoRunPlan(input: MizuhoRun): Promise<PersistRunPlan> {
  const artifacts = [];
  const sanitized = new Set<string>();
  const units: TerminalUnit[] = [];
  const seen = new Set<string>();
  for (const artifact of input.artifacts) {
    if (seen.has(artifact.unitKey)) throw new Error("duplicate-collection-unit");
    seen.add(artifact.unitKey);
    let bytes: Uint8Array;
    if (artifact.mediaType === "text/html") {
      if (sanitizeMizuhoPage(artifact.body) !== artifact.body)
        throw new Error("unsafe-collection-artifact");
      bytes = new TextEncoder().encode(artifact.body);
      sanitized.add(artifact.artifactKey);
    } else {
      // The client validated the file; it is kept byte for byte, with no step.
      // Check again that its key, unit, type and first bytes agree.
      const kind = artifact.mediaType === "text/csv" ? "csv" : "pdf";
      const key = STATEMENT_KEY.exec(artifact.artifactKey);
      bytes = artifact.body;
      if (
        !(bytes instanceof Uint8Array) ||
        artifact.dataset !== `mizuho-ordinary-statement-${kind}` ||
        !key ||
        key[5] !== kind ||
        artifact.unitKey !== `ordinary:${key[1]}:${key[2]}:statement-${kind}:${key[3]}:${key[4]}` ||
        artifact.partial !== false ||
        bytes.byteLength === 0 ||
        !startsWith(bytes, kind === "pdf" ? PDF_PREFIX : CSV_PREFIX)
      )
        throw new Error("unsafe-collection-artifact");
    }
    artifacts.push({
      artifactKey: artifact.artifactKey,
      unitKey: artifact.unitKey,
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      mediaType: artifact.mediaType,
      role: artifact.mediaType === "text/html" ? "sanitized_provider_capture" : "provider_export",
      body: { kind: "bytes" as const, bytes },
    });
    units.push({
      unitKey: artifact.unitKey,
      unitKind: artifact.mediaType === "text/html" ? "container" : "document",
      artifactCount: 1,
      coverageStatus: artifact.partial ? "partial" : "complete",
    });
  }
  for (const unitKey of input.failedUnits) {
    if (seen.has(unitKey)) throw new Error("duplicate-collection-unit");
    seen.add(unitKey);
    units.push({
      unitKey,
      unitKind: "container",
      artifactCount: 0,
      coverageStatus: "unknown",
      safeErrorCode: closedCode(
        input.failedUnitCodes?.[unitKey] ?? (input.failed ? input.failureCode : undefined),
        input.loginError ?? "collection-unit-failed",
      ),
    });
  }
  if (input.failed && artifacts.length > 0) throw new Error("inconsistent-collection-outcome");
  if (!input.failed && artifacts.length === 0) throw new Error("empty-collection-success");
  // Fetching the requested first page can succeed while total history coverage
  // remains partial. A failed requested unit is an acquisition failure instead.
  const providerOutcome = input.failed
    ? "failed"
    : input.failedUnits.length
      ? "partial"
      : "success";
  return {
    run: {
      source: MIZUHO_SOURCE,
      producer: MIZUHO_PRODUCER,
      producerVersion: input.version,
      runId: input.runId,
      attemptId: input.runId,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      requestedScope: {
        scopeKind: "unspecified",
        startValue: null,
        endValue: null,
        unitKeys: units.map((u) => u.unitKey),
      },
      providerOutcome,
      coverageStatus: input.partial ? "partial" : "unknown",
      persistenceComplete: true,
      // A run that is not a success must name why (the manifest refuses it
      // otherwise); a partial run carries its failed units' code.
      ...(providerOutcome === "success"
        ? {}
        : {
            safeErrorCode:
              providerOutcome === "failed"
                ? closedCode(input.failureCode, input.loginError ?? "collection-failed")
                : "collection-unit-failed",
          }),
      units,
      ranges: [],
      reports: [
        { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: providerOutcome },
        // The account list shows every registered account, so one with only
        // ordinary deposits says no other product is held (ADR 0152).
        usageCheckReport(
          "other-accounts",
          input.otherAccountCount === undefined
            ? "unreadable"
            : input.otherAccountCount === 0
              ? "unused"
              : "in_use",
        ),
      ],
      transformations: artifacts
        .filter((a) => sanitized.has(a.artifactKey))
        .map((a, index) => ({
          transformationId: `sanitize-${index}`,
          stepKind: "redacted",
          transformerId: "collector-mizuho-bank",
          transformerVersion: input.version,
          inputArtifactKeys: [],
          outputArtifactKey: a.artifactKey,
        })),
    },
    artifacts,
  };
}

export async function persistMizuhoRun(bucket: R2BucketLike, input: MizuhoRun) {
  return persistRun(bucket, await mizuhoRunPlan(input));
}
