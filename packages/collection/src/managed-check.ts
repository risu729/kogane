// The check that a collector's managed container works, before it collects
// (ADR 0043, amendment of 2026-12-24): start it, let the collection's own
// browser open this Worker's `/health` through the internal relay, stop it. It
// runs after a collection, from the Durable Object's alarm, and writes one line.
//
// The relay it is given leads to the collector's own Worker alone, so a check
// cannot contact the provider.
import { safeErrorDetails } from "../../collector-diagnostics/src/index";
import type { ManagedContainer } from "./managed-container";
import type { ScheduledResult } from "./schedule-result";

/** The host name under which a managed container reaches its relay. */
export const MANAGED_RELAY_HOST = "relay.internal";
const CHECK_LIMIT_MS = 90_000;

type Log = (level: "log" | "warn" | "error", record: Record<string, unknown>) => void;

/** The body of a managed collector's alarm. It never throws. */
export async function checkManagedContainer(options: {
  container: Pick<ManagedContainer, "subordinateRun" | "beginRun" | "fetch" | "endRun">;
  /** The log line's name. */
  event: string;
  workerVersion: string;
  /** Can trail the Worker's for some minutes after a deployment. */
  durableObjectVersion: string;
  log: Log;
}): Promise<void> {
  const { container } = options;
  const record: Record<string, unknown> = {
    event: options.event,
    workerVersion: options.workerVersion,
    durableObjectVersion: options.durableObjectVersion,
  };
  let runId: string | undefined;
  let stage = "start";
  let ok = false;
  try {
    const run = await container.subordinateRun();
    record["runId"] = runId = run.runId;
    Object.assign(record, await container.beginRun(run));
    stage = "relay";
    const response = await container.fetch(runId, "/relay-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ relayUrl: `ws://${MANAGED_RELAY_HOST}/tcp?runId=${runId}` }),
      signal: AbortSignal.timeout(CHECK_LIMIT_MS),
    });
    record["containerStatus"] = response.status;
    const answer: Record<string, unknown> = response.ok ? await response.json() : {};
    ok = answer["ok"] === true;
    for (const key of ["httpStatus", "browserMs", "pageMs"])
      if (typeof answer[key] === "number") record[key] = answer[key];
  } catch (error) {
    Object.assign(record, safeErrorDetails(error));
  }
  const failedStage = ok ? undefined : stage;
  const stopping = Date.now();
  try {
    if (runId !== undefined) {
      record["destroyed"] = (await container.endRun(runId)).destroyed;
      record["stopMs"] = Date.now() - stopping;
    }
  } catch {
    // The stored alarm stops it instead.
    ok = false;
    stage = "stop";
  }
  options.log(ok ? "log" : "error", {
    ...record,
    outcome: ok ? "ok" : "failed",
    ...(ok ? {} : { stage: failedStage ?? stage }),
  });
}

/**
 * Asks for the check after a collection that ran. Not after a refused lease or
 * a deferral: another run may be collecting then. It never changes a
 * collection's result.
 */
export function checkAfterCollection(
  result: ScheduledResult,
  ctx: { waitUntil(task: Promise<unknown>): void },
  options: { event: string; request: () => Promise<boolean>; log: Log },
): void {
  if (result.runIds.length === 0) return;
  ctx.waitUntil(
    (async () => {
      try {
        if (!(await options.request()))
          options.log("warn", { event: options.event, outcome: "skipped" });
      } catch (error) {
        options.log("error", {
          event: options.event,
          outcome: "failed",
          stage: "request",
          ...safeErrorDetails(error),
        });
      }
    })(),
  );
}
