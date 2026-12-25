import { WorkerEntrypoint } from "cloudflare:workers";
import worker, { alarmCollection } from "./worker";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import { runCollectorOperation } from "../../../packages/collection/src/operation-rpc";
import { sourceForCron } from "./inquiry";
export class ScheduledCollection extends WorkerEntrypoint<Env> {
  /** The job's trigger says which of the two connections runs. */
  async runScheduled(cron: string, scheduledTime: number): Promise<ScheduledResult> {
    if (sourceForCron(cron) === null || !Number.isSafeInteger(scheduledTime) || scheduledTime < 0)
      return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
    return alarmCollection(this.env, cron, scheduledTime);
  }
  /**
   * One accepted operations-API request for one of this collector's
   * connections (ADR 0048): checked against the closed connection table, then
   * run exactly as the connection's alarm runs it, under the same execution
   * lease.
   */
  async runOperation(request: unknown): Promise<ScheduledResult> {
    return runCollectorOperation(request, "collector-recruit", (cron, time) =>
      this.runScheduled(cron, time),
    );
  }
}
export default worker;
