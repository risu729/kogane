// Which collector a collection request reaches, and whether the Processor
// would start it (ADR 0048). The dispatch lane decides with these functions,
// and the schedules snapshot reports with the same ones, so the page that
// offers 収集を依頼 cannot disagree with the lane that runs it.
import { coreSourceId } from "../../../../packages/application/src/collection/index.ts";
import { connectionFor } from "../../../../packages/application/src/index.ts";
import {
  OPERATION_CONNECTIONS,
  type OperationConnection,
} from "../../../../packages/collection/src/operation-rpc.ts";
import type { ScheduleCollectionRequest } from "../../../../packages/collection/src/schedule-model.ts";

export function opsDispatchEnabled(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

export interface CollectionTargetEnv {
  OPS_DISPATCH_ENABLED?: string | undefined;
}

/**
 * What a collection request for this schedule job would be: the CORE source
 * id a request names, and whether the dispatch lane would start it. Null when
 * no collector connection serves a request for the job. The request also names
 * the job, because a source with several accounts has one job for each.
 *
 * `dispatch` is a closed code:
 *   * `enabled` — the lane runs, and it calls every connection;
 *   * `lane_disabled` — `OPS_DISPATCH_ENABLED` is off, so nothing is dispatched.
 * `enabled` does not promise a start: a maintenance window, a held lease or a
 * missing collector binding still holds or declines a request.
 */
export function collectionRequestTarget(
  env: CollectionTargetEnv,
  scheduleId: string,
  connections: readonly OperationConnection[] = OPERATION_CONNECTIONS,
): ScheduleCollectionRequest | null {
  const connection = connections.find(
    (entry) => entry.connectionId === scheduleId && entry.action === "collect",
  );
  if (!connection) return null;
  const source = coreSourceId(connection.terminalSource);
  if (!connectionFor(connections, source, "collect", scheduleId)) return null;
  return {
    source: source!,
    dispatch: opsDispatchEnabled(env.OPS_DISPATCH_ENABLED) ? "enabled" : "lane_disabled",
  };
}
