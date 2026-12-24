import { createTrace } from "../../../packages/collector-diagnostics/src/trace";

/**
 * The `collector-trace` emitter of one V Point invocation (ADR 0135): every
 * provider request, operation and failure is a line under the run's id.
 */
export type VPointTrace = ReturnType<typeof createTrace>;

/** A trace with every value in `secrets` registered before its first line. */
export function vPointTrace(runId: string, secrets: Iterable<unknown> = []): VPointTrace {
  const trace = createTrace("v-point", runId);
  for (const value of secrets) registerSecret(trace, value);
  return trace;
}

/**
 * Registers a login ID, a code, an e-mail address or a cookie header: the
 * value itself, its form without spaces and hyphens (a member number is
 * accepted either way) and, for a cookie header, every cookie value in it.
 */
export function registerSecret(trace: VPointTrace, value: unknown): void {
  if (typeof value !== "string") return;
  trace.secret(value);
  trace.secret(value.replace(/[\s-]+/gu, ""));
  if (value.includes("=")) {
    for (const pair of value.split(";")) {
      const index = pair.indexOf("=");
      if (index > 0) trace.secret(pair.slice(index + 1).trim());
    }
  }
}

/**
 * The global `fetch`, read on each call, with every request written as a line.
 * `signal` ends a request, or the reading of its answer, that is under way.
 */
export function tracedFetch(trace: VPointTrace, signal?: AbortSignal) {
  return trace.fetch((input, init) => fetch(input, signal ? { ...init, signal } : init));
}
