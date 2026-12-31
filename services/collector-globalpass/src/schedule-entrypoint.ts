import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import worker, { alarmCollection } from "./worker";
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
    return alarmCollection(this.env, cron, scheduledTime, requested);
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
/**
 * The Durable Object class of the container that collected until 2026-12-26.
 * Nothing is bound to it. It stays declared until the release after its
 * application's deletion, which deletes the class (ADR 0043).
 */
export class GlobalPassCollectorContainer extends DurableObject<Env> {
  /** A run that the previous version began still calls this before its start. */
  async standAside(): Promise<void> {}
}
export { GlobalPassCollector, GlobalPassRelay } from "./managed";
