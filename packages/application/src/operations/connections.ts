import {
  OPERATION_CONNECTIONS,
  type OperationConnection,
} from "../../../collection/src/operation-rpc.ts";
import { coreSourceId } from "../collection/descriptors.ts";
import { commandError, type CommandError } from "../command/errors.ts";

/** The collector jobs that serve a CORE source for an action. */
function serving(
  connections: readonly OperationConnection[],
  coreSource: string,
  action: OperationConnection["action"],
): readonly OperationConnection[] {
  return connections.filter(
    (entry) => entry.action === action && coreSourceId(entry.terminalSource) === coreSource,
  );
}

/**
 * The one connection that serves a CORE source for an action: the named
 * collector job whose terminals register under that source. A source with
 * several accounts has one job for each (ADR 0165), and then `job` says which.
 * None, or several without a name, is no connection, never a guess.
 */
export function connectionFor(
  connections: readonly OperationConnection[],
  coreSource: string | null,
  action: OperationConnection["action"],
  job: string | null = null,
): OperationConnection | null {
  if (coreSource === null) return null;
  const matches = serving(connections, coreSource, action).filter(
    (entry) => job === null || entry.connectionId === job,
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Why a collection request can't name its job, or null. A source no collector
 * serves is not refused here: the dispatch lane declines it (ADR 0048).
 */
export function collectionJobError(
  source: string,
  job: string | undefined,
  connections: readonly OperationConnection[] = OPERATION_CONNECTIONS,
): CommandError | null {
  if (job !== undefined)
    return connectionFor(connections, source, "collect", job)
      ? null
      : commandError("target_missing", ["job"]);
  return serving(connections, source, "collect").length > 1
    ? commandError("target_ambiguous", ["job"])
    : null;
}
