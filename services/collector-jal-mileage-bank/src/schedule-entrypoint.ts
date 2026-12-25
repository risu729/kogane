import { WorkerEntrypoint } from "cloudflare:workers";
import { runCollectorOperation } from "../../../packages/collection/src/operation-rpc";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import worker, { alarmCollection } from "./worker";

export class ScheduledCollection extends WorkerEntrypoint<Env> {
  async runScheduled(cron: string, scheduledTime: number): Promise<ScheduledResult> {
    if (cron !== "10 23 * * *" || !Number.isSafeInteger(scheduledTime) || scheduledTime < 0)
      return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
    return alarmCollection(this.env, cron, scheduledTime);
  }
  /**
   * One accepted operations-API request for this collector's connection
   * (ADR 0048): checked against the closed connection table, then run exactly
   * as the connection's alarm runs it, under the same execution lease.
   */
  async runOperation(request: unknown): Promise<ScheduledResult> {
    return runCollectorOperation(request, "collector-jal-mileage-bank", (cron, time) =>
      this.runScheduled(cron, time),
    );
  }
}
export default worker;
