import { WorkerEntrypoint } from "cloudflare:workers";
import worker, { alarmCollection } from "./worker";
import { checkRelayAfter } from "./managed";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import { runCollectorOperation } from "../../../packages/collection/src/operation-rpc";
export class ScheduledCollection extends WorkerEntrypoint<Env> {
  async runScheduled(cron: string, scheduledTime: number): Promise<ScheduledResult> {
    return this.#run(cron, scheduledTime, false);
  }
  async #run(cron: string, scheduledTime: number, requested: boolean): Promise<ScheduledResult> {
    if (
      !["17 18 * * *"].includes(cron) ||
      !Number.isSafeInteger(scheduledTime) ||
      scheduledTime < 0
    )
      return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
    const result = await alarmCollection(this.env, cron, scheduledTime, requested);
    checkRelayAfter(result, this.env, this.ctx);
    return result;
  }
  /**
   * One accepted operations-API request for this collector's connection
   * (ADR 0048): checked against the closed connection table, then run as the
   * connection's alarm runs it, under the same execution lease, except that it
   * reads every offered month whatever the day (ADR 0026 amendment 2026-12-24).
   */
  async runOperation(request: unknown): Promise<ScheduledResult> {
    return runCollectorOperation(request, "collector-globalpass", (cron, time) =>
      this.#run(cron, time, true),
    );
  }
}
export default worker;
export { GlobalPassCollectorContainer } from "./worker";
export { GlobalPassCollector, GlobalPassRelay } from "./managed";
