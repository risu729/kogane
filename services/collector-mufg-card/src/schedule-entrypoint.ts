import { WorkerEntrypoint } from "cloudflare:workers";
import { runCollectorOperation } from "../../../packages/collection/src/operation-rpc";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import { CARDS } from "./connections";
import worker, { alarmCollection } from "./worker";

export class ScheduledCollection extends WorkerEntrypoint<Env> {
  async runScheduled(cron: string, scheduledTime: number): Promise<ScheduledResult> {
    return this.#run(cron, scheduledTime, false);
  }
  async #run(cron: string, scheduledTime: number, everyMonth: boolean): Promise<ScheduledResult> {
    if (!Object.hasOwn(CARDS, cron) || !Number.isSafeInteger(scheduledTime) || scheduledTime < 0)
      return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
    return alarmCollection(this.env, cron, scheduledTime, everyMonth);
  }
  /**
   * One accepted operations-API request for this collector's connection
   * (ADR 0048): checked against the closed connection table, then run as the
   * connection's alarm runs it, under the same execution lease, except that it
   * reads every confirmed month the provider offers.
   */
  async runOperation(request: unknown): Promise<ScheduledResult> {
    return runCollectorOperation(request, "collector-mufg-card", (cron, time) =>
      this.#run(cron, time, true),
    );
  }
}
export default worker;
