// A usage check: what a scheduled run says about data the provider offers and
// the collector does not store, because the owner held or used none of it or
// because no page with content was ever seen (ADR 0152). The run looks at a
// page it already reads, or one cheap page more, and answers whether that is
// still so. The answer is one run-level entry of the terminal's `reports[]`,
// which nothing but the usage check store reads: it changes neither the run's
// outcome nor what happens to the data beside it.
import type { TerminalManifest, TerminalReport } from "./manifest";

const USAGE_CHECK_REPORT_KIND = "usage-check";

/**
 * `unused`: the page was read and shows nothing held or used. `in_use`: it
 * shows something Kogane does not collect. `unreadable`: the page could not be
 * read, or its shape is neither, so the check knows nothing.
 */
export type UsageCheckResult = "unused" | "in_use" | "unreadable";

const RESULT_BY_OUTCOME: Record<TerminalReport["outcome"], UsageCheckResult> = {
  success: "unused",
  partial: "in_use",
  failed: "unreadable",
};
const OUTCOMES: Record<UsageCheckResult, TerminalReport["outcome"]> = {
  unused: "success",
  in_use: "partial",
  unreadable: "failed",
};

const CHECK = /^[a-z][a-z0-9-]{0,63}$/u;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const REPORT_REF = /^usage-check\.([a-z][a-z0-9-]{0,63})(?:\.([A-Za-z0-9][A-Za-z0-9._-]{0,99}))?$/u;

/**
 * The report entry of one check, named as in `USAGE_CHECKS`
 * (packages/application/src/collection/usage-checks.ts).
 *
 * `scope` is for a source whose runs each see only a part of it, one card or
 * one connection: the answers of two scopes are kept apart, and one in use is
 * enough. It must be opaque, never an account number or a name, and name the
 * same card on every run: a position in the provider's list does only as long
 * as that order stands.
 */
export function usageCheckReport(
  check: string,
  result: UsageCheckResult,
  scope?: string,
): TerminalReport {
  if (!CHECK.test(check)) throw new Error("invalid_usage_check");
  if (scope !== undefined && !SCOPE.test(scope)) throw new Error("invalid_usage_check_scope");
  return {
    reportRef: `usage-check.${check}${scope === undefined ? "" : `.${scope}`}`,
    reportKind: USAGE_CHECK_REPORT_KIND,
    scope: "run",
    outcome: OUTCOMES[result],
  };
}

export interface UsageCheckAnswer {
  readonly check: string;
  /** `""` for a check without a scope. */
  readonly scope: string;
  readonly result: UsageCheckResult;
}

/** The usage check answers a terminal holds. An entry `usageCheckReport` cannot make is no answer. */
export function usageCheckAnswers(manifest: Pick<TerminalManifest, "reports">): UsageCheckAnswer[] {
  return manifest.reports.flatMap((report) => {
    if (report.reportKind !== USAGE_CHECK_REPORT_KIND) return [];
    const match = REPORT_REF.exec(report.reportRef);
    if (!match) return [];
    return [{ check: match[1]!, scope: match[2] ?? "", result: RESULT_BY_OUTCOME[report.outcome] }];
  });
}
