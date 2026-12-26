import { WorkerEntrypoint } from "cloudflare:workers";
import { runCollectorOperation } from "../../../packages/collection/src/operation-rpc";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import worker, { alarmCollection } from "./worker";

export class ScheduledCollection extends WorkerEntrypoint<Env> {
  async runScheduled(cron: string, scheduledTime: number): Promise<ScheduledResult> {
    return this.#run(cron, scheduledTime, false);
  }
  async #run(cron: string, scheduledTime: number, requested: boolean): Promise<ScheduledResult> {
    if (cron !== "40 22 * * *" || !Number.isSafeInteger(scheduledTime) || scheduledTime < 0)
      return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
    return alarmCollection(this.env, requested);
  }
  /**
   * One accepted operations-API request for this collector's connection
   * (ADR 0048): checked against the closed connection table, then run as the
   * connection's alarm runs it, under the same execution lease, except that it
   * reads every month the statement page offers and waits for the owner when
   * the bank asks for a further check.
   */
  async runOperation(request: unknown): Promise<ScheduledResult> {
    return runCollectorOperation(request, "collector-sumishin-sbi-bank", (cron, time) =>
      this.#run(cron, time, true),
    );
  }
}
export default worker;
