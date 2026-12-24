// A usage check: what a scheduled run says about data the provider offers and
// the collector does not store, because the owner held or used none of it or
// because no page with content was ever seen (ADR 0152). The run looks at a
// page it already reads, or one cheap page more, and answers whether that is
// still so. It is one more `terminal-v1` unit with no artifact, so it can say
// "started using it" without failing the run or touching the data beside it.
import type { TerminalUnit } from "./manifest";

export const USAGE_CHECK_UNIT_KIND = "usage-check";

/**
 * `unused`: the page was read and shows nothing held or used. `in_use`: it
 * shows something Kogane does not collect. `unreadable`: the page could not be
 * read, or its shape is neither, so the check knows nothing.
 */
export const USAGE_CHECK_RESULTS = ["unused", "in_use", "unreadable"] as const;
export type UsageCheckResult = (typeof USAGE_CHECK_RESULTS)[number];

const CHECK = /^[a-z][a-z0-9-]{0,63}$/u;

/** The unit key of a check, by its name in `USAGE_CHECKS` (packages/application). */
export function usageCheckUnitKey(check: string): string {
  if (!CHECK.test(check)) throw new Error("invalid_usage_check");
  return `${USAGE_CHECK_UNIT_KIND}:${check}`;
}

/**
 * The terminal unit of one check. It carries no error code on purpose: a unit
 * with one is recorded as failed, and `in_use` is a finding, not a failure.
 */
export function usageCheckUnit(check: string, result: UsageCheckResult): TerminalUnit {
  return {
    unitKey: usageCheckUnitKey(check),
    unitKind: USAGE_CHECK_UNIT_KIND,
    artifactCount: 0,
    coverageStatus: result === "unused" ? "complete" : result === "in_use" ? "partial" : "unknown",
  };
}
