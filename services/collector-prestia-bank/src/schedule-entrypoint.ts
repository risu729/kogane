import { WorkerEntrypoint } from "cloudflare:workers";
import worker, { alarmCollection } from "./worker";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import { runCollectorOperation } from "../../../packages/collection/src/operation-rpc";
export class ScheduledCollection extends WorkerEntrypoint<Env> {
  async runScheduled(cron: string, scheduledTime: number): Promise<ScheduledResult> {
    return this.#run(cron, scheduledTime, false);
  }
  async #run(
    cron: string,
    scheduledTime: number,
    everyStatement: boolean,
  ): Promise<ScheduledResult> {
    if (cron !== "30 21 * * *" || !Number.isSafeInteger(scheduledTime) || scheduledTime < 0)
      return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
    return alarmCollection(this.env, cron, scheduledTime, everyStatement);
  }
  /**
   * One accepted operations-API request for this collector's connection
   * (ADR 0048): checked against the closed connection table, then run as the
   * connection's alarm runs it, under the same execution lease, except that it
   * reads every statement whatever the day (ADR 0042 amendment 2026-12-24).
   */
  async runOperation(request: unknown): Promise<ScheduledResult> {
    return runCollectorOperation(request, "collector-prestia-bank", (cron, time) =>
      this.#run(cron, time, true),
    );
  }
}
export default worker;
