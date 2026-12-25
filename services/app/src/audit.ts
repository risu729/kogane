// This Worker's adapter over the common audit record (ADR 0064).
//
// Every operator route (`ui`), every agent route (`agent-http`) and every MCP
// tool call (`mcp`) of this Worker runs through `executeOperation`
// (`packages/application/src/operation-path/`), with the context built here:
// the verified subject, the request's correlation id (the request id the
// Worker already logs), and the sink that writes the answer records under the
// daily caps. This module is the only writer of `read`, `replayed`, `refused`
// and `failed` records for those paths — a refusal the Processor made comes
// back as the Processor's closed code and is recorded here once. Effect
// records are their writers' own (`OperationCall.effect`).
//
// Recording never changes an answer: a record that cannot be written marks the
// request, and the request log line carries `audit_write_failed`.
import {
  type AnswerOutcome,
  appendAnswerRecord,
  AUDIT_RECORDED_HEADER,
  AUDIT_WRITE_FAILED,
  catalogueEntry,
  d1CommandStore,
  type ExecuteContext,
  executeOperation,
  type OperationCall,
  type OperationName,
  type SubjectPath,
} from "../../../packages/application/src/index";
import type { ToolResult } from "./agent-service";
import { HttpError } from "./http";

interface AuditState {
  correlationId: string;
  failed: boolean;
}

// Per request, keyed by the Request object itself, so no route signature has
// to carry it: the Worker binds it before routing and reads it for the log.
const states = new WeakMap<Request, AuditState>();

/** Binds the request id the Worker logs as the correlation id of every record of this request. */
export function beginAudit(request: Request, requestId: string): void {
  states.set(request, { correlationId: requestId, failed: false });
}

function stateOf(request: Request): AuditState {
  let state = states.get(request);
  if (!state) {
    state = { correlationId: crypto.randomUUID(), failed: false };
    states.set(request, state);
  }
  return state;
}

/** `audit_write_failed` when a record of this request could not be written, else null. */
export function auditLogCode(request: Request): typeof AUDIT_WRITE_FAILED | null {
  return states.get(request)?.failed ? AUDIT_WRITE_FAILED : null;
}

/**
 * The context of one audited call on `path` by the verified `subject`. The
 * principal is the subject unless the boundary already built another one (an
 * MCP client is `mcp-client:<sub>`, ADR 0047); an operator route grades its
 * subject inside the call instead.
 */
export function auditContext(
  request: Request,
  env: Env,
  path: SubjectPath,
  subject: string,
  principal: string = subject,
): ExecuteContext {
  const state = stateOf(request);
  return {
    path,
    subject,
    principal,
    correlationId: state.correlationId,
    sink: { append: (row) => appendAnswerRecord(d1CommandStore(env.DB), row) },
    onWriteFailure: () => {
      state.failed = true;
    },
  };
}

/**
 * The Processor did not answer, or its answer was lost: the App records
 * `failed` with `upstream_unavailable` while the caller gets the answer it
 * always got. If the Processor applied the operation anyway, its own
 * `applied` record under the same correlation id is the authoritative one.
 */
export class UpstreamLost extends HttpError {}

const FIELD = /^(?:body|[a-z][A-Za-z]{0,31}(?:\.(?:[a-z][A-Za-z]{0,31}|[0-9]{1,3})){0,3})$/u;

/**
 * A thrown refusal as a record. Only the schema paths of a validation refusal
 * are kept, as `field:` references; any other ref of an error (an id the
 * caller sent, a plan id) is not copied. A route or tool this deployment
 * does not serve (`404 not_found`) is not an operation and is not recorded.
 */
function errorOutcome(error: unknown): AnswerOutcome {
  if (error instanceof UpstreamLost) return { result: "failed", code: "upstream_unavailable" };
  if (!(error instanceof HttpError)) return { result: "failed", code: "internal_error" };
  if (error.status === 404 && error.code === "not_found") return { result: "skip" };
  return {
    result: error.status >= 500 ? "failed" : "refused",
    code: error.code,
    fields:
      error.code === "invalid_request"
        ? error.refs
            .map((ref) => (ref === "(body)" ? "body" : ref))
            .filter((ref) => FIELD.test(ref))
        : [],
  };
}

/** The closed code of an error body (`{error}` or a financial error's `{code}`), or null. */
function bodyCode(body: unknown): string | null {
  if (body === null || typeof body !== "object") return null;
  const value =
    (body as { error?: unknown }).error ?? (body as { code?: unknown }).code ?? undefined;
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(value) ? value : null;
}

/** A refusal or failure answered with a status rather than thrown. */
function statusOutcome(status: number, body: unknown): AnswerOutcome {
  const failed = status >= 500;
  return {
    result: failed ? "failed" : "refused",
    code: bodyCode(body) ?? (failed ? "internal_error" : "request_refused"),
  };
}

/**
 * How the Processor answered a forwarded write: its own `applied` record when
 * it set the recorded header, otherwise the quiet result (a read, a replay)
 * or its closed refusal code, which this Worker then records once.
 */
export function upstreamOutcome(
  status: number,
  headers: Headers,
  text: string,
  quiet: AnswerOutcome,
): AnswerOutcome {
  if (status >= 200 && status < 300)
    return headers.get(AUDIT_RECORDED_HEADER) === "1" ? { result: "effect" } : quiet;
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* A body that is not JSON carries no code. */
  }
  return statusOutcome(status, body);
}

// Errors a chokepoint already recorded on their way out, so an outer
// transport wrapper does not record the same refusal twice.
const recordedErrors = new WeakSet<object>();
function recordedError(error: unknown): AnswerOutcome {
  if (error !== null && typeof error === "object") recordedErrors.add(error);
  return errorOutcome(error);
}
/** Whether a chokepoint already recorded this thrown error. */
function alreadyRecorded(error: unknown): boolean {
  return error !== null && typeof error === "object" && recordedErrors.has(error);
}

/** One answered route: the response, and what the record of it is. */
export interface Answer {
  response: Response;
  outcome: AnswerOutcome;
}

/** Runs one route through the chokepoint and answers its response unchanged. */
export async function auditedRoute(
  context: ExecuteContext,
  operation: OperationName,
  run: (call: OperationCall) => Promise<Answer>,
): Promise<Response> {
  const answer = await executeOperation(context, operation, run, {
    value: (value) => value.outcome,
    error: recordedError,
  });
  return answer.response;
}

/**
 * Whether rows follow a card settlement page: its next page is offered, or
 * withheld because the row budget refuses it (`nextPage: "budget_exceeded"`,
 * `nextOffset: null`).
 */
export function rowsFollow(value: Record<string, unknown>): boolean {
  if (typeof value["nextPage"] === "string") return value["nextPage"] !== "none";
  return typeof value["nextOffset"] === "number";
}

/** How many rows an agent tool's answer carried, and whether more exist: a count, never data. */
function toolRows(operation: OperationName, body: unknown): { rows: number; truncated: boolean } {
  const value = (body ?? {}) as Record<string, unknown>;
  if (operation === "instruments.history" || operation === "accounts.history")
    return {
      rows: Array.isArray(value["entries"]) ? value["entries"].length : 0,
      truncated: false,
    };
  // One row per source the coverage answer counts; never the counts themselves.
  if (operation === "instruments.coverage")
    return { rows: Array.isArray(value["rows"]) ? value["rows"].length : 0, truncated: false };
  // Reviews on the page; truncated when rows follow, whether the next page is
  // offered or withheld by the budget (ADR 0081, 2026-11-08 amendment). An
  // ownership review is one candidate.
  if (operation === "card-settlements.read")
    return {
      rows: Array.isArray(value["items"]) ? value["items"].length : 0,
      truncated: rowsFollow(value),
    };
  // Statements on the grouped page, never their candidates; truncated when
  // rows follow.
  if (operation === "card-settlements.statements")
    return {
      rows: Array.isArray(value["statements"]) ? value["statements"].length : 0,
      truncated: rowsFollow(value),
    };
  if (operation === "card-settlements.ownership") return { rows: 1, truncated: false };
  if (operation === "economic-readiness.read") {
    const manifest = value["manifest"] as { rows?: unknown } | undefined;
    return { rows: Array.isArray(manifest?.rows) ? manifest.rows.length : 0, truncated: false };
  }
  if (operation === "audit.search")
    return {
      rows: Array.isArray(value["records"]) ? value["records"].length : 0,
      truncated: typeof value["cursor"] === "string",
    };
  if (operation === "audit.get") return { rows: value["record"] ? 1 : 0, truncated: false };
  if (operation === "financial.query") {
    const result = (value["result"] ?? {}) as Record<string, unknown>;
    const coverage = (result["coverage"] ?? {}) as Record<string, unknown>;
    return {
      rows: countOf(result["data"]),
      truncated:
        (typeof result["nextCursor"] === "string" && result["nextCursor"] !== "") ||
        coverage["truncated"] === true,
    };
  }
  if (operation === "explain")
    return {
      rows: Array.isArray(value["nodes"]) ? value["nodes"].length : 0,
      truncated: value["truncated"] === true,
    };
  // One page of operations summaries; a next cursor means more remain.
  if (operation === "ops.operation.list")
    return {
      rows: Array.isArray(value["operations"]) ? value["operations"].length : 0,
      truncated: typeof value["nextCursor"] === "string",
    };
  // A page of events counts its items; the per-card view (ADR 0125) its cards,
  // truncated when more cards exist than it lists.
  if (operation === "purchases.explain") {
    const data = value["data"];
    const page =
      data !== null && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {};
    const cards = page["cards"];
    if (Array.isArray(cards))
      return { rows: cards.length, truncated: page["cardsTruncated"] === true };
    // The line view (ADR 0125 amendment) its lines, truncated while lines follow.
    const lines = page["lines"];
    if (Array.isArray(lines))
      return {
        rows: lines.length,
        truncated:
          typeof page["nextCursor"] === "string" || value["nextPage"] === "budget_exceeded",
      };
    return { rows: countOf(data), truncated: false };
  }
  // One reconstructed state (of one account or a scope, ADR 0116), when there is one to show.
  if (operation === "reconstructed-state.read")
    return { rows: value["reconstruction"] ? 1 : 0, truncated: false };
  // The dated reported state: its accounts, its payables and its
  // scheduled-payment captures. A read past the route's bound is refused,
  // never cut, so it is never truncated.
  if (operation === "reported-state.read")
    return {
      rows:
        (Array.isArray(value["accounts"]) ? value["accounts"].length : 0) +
        (Array.isArray(value["payables"]) ? value["payables"].length : 0) +
        (Array.isArray(value["scheduledPayments"]) ? value["scheduledPayments"].length : 0),
      truncated: false,
    };
  // One UI page read (`{ schemaVersion, data }`, src/page-read-tools.ts): the
  // page's `items` or `rows`, else its first list (connections, transactions, …), truncated
  // when the page says more follow (`coverage.truncated`, `page.hasMore`, a
  // `nextCursor`); one detail is one row.
  if (operation === "observations.get" || operation === "evidence.raw.read")
    return { rows: value["data"] ? 1 : 0, truncated: false };
  // The report list's items, truncated while a cursor follows (the list has no
  // `coverage` or `page`); one report or one explanation is one row, never its
  // events.
  if (operation === "reports.read") {
    const data = (value["data"] ?? null) as Record<string, unknown> | null;
    if (data && Array.isArray(data["items"]))
      return { rows: data["items"].length, truncated: typeof data["nextCursor"] === "string" };
    return { rows: data ? 1 : 0, truncated: false };
  }
  // The collection quality account view (ADR 0088) counts the cells it read
  // (its `cells`, a number), never an account; its full answer is never cut,
  // and its summary is truncated while more lines follow (ADR 0123,
  // amendment 2026-11-20). The summary and the cell page fall through to the
  // page rule below.
  if (operation === "collection-quality.read") {
    const data = (value["data"] ?? {}) as Record<string, unknown>;
    if (typeof data["cells"] === "number" && Array.isArray(data["accounts"]))
      return {
        rows: data["cells"],
        truncated: ((data["coverage"] ?? {}) as Record<string, unknown>)["truncated"] === true,
      };
    // The status view counts its job lines; its summary is truncated while
    // more lines follow (ADR 0045, amendment 2026-12-25).
    if (data["view"] === "status" && Array.isArray(data["sources"]))
      return {
        rows: data["sources"].length,
        truncated: ((data["coverage"] ?? {}) as Record<string, unknown>)["truncated"] === true,
      };
  }
  if (
    operation === "identity.read" ||
    operation === "store.read" ||
    operation === "observations.list" ||
    operation === "balances.read" ||
    operation === "rewards.read" ||
    operation === "reported-holdings-change.read" ||
    operation === "asset-value.read" ||
    operation === "portfolio-valuations.read" ||
    operation === "bitcoin-gains.read" ||
    operation === "holding-gains.read" ||
    operation === "investment-income.read" ||
    operation === "events.read" ||
    operation === "collection-quality.read" ||
    operation === "evidence.read" ||
    operation === "schedules.read"
  ) {
    const data = (value["data"] ?? {}) as Record<string, unknown>;
    const coverage = (data["coverage"] ?? {}) as Record<string, unknown>;
    const page = (data["page"] ?? {}) as Record<string, unknown>;
    // The events pages name their coverage `dataCoverage` (A10).
    const dataCoverage = (data["dataCoverage"] ?? {}) as Record<string, unknown>;
    // `items` or `rows` when the page has them: a reward expiry page lists
    // its provider display sections before its rows.
    const list = Array.isArray(data["items"])
      ? data["items"]
      : Array.isArray(data["rows"])
        ? data["rows"]
        : data;
    return {
      rows: countOf(list),
      truncated:
        coverage["truncated"] === true ||
        dataCoverage["truncated"] === true ||
        page["hasMore"] === true ||
        typeof data["nextCursor"] === "string" ||
        // The asset value's summary counts the items it left out for its bytes.
        (typeof data["itemsOmitted"] === "number" && data["itemsOmitted"] > 0) ||
        // The one paging contract (ADR 0128): a read with no deprecated field says it here.
        ((data["paging"] ?? {}) as Record<string, unknown>)["hasMore"] === true,
    };
  }
  // A page of statements; more remain when a next page is offered or withheld
  // by the budget.
  if (operation === "card-settlements.unmatched")
    return {
      rows: Array.isArray(value["items"]) ? value["items"].length : 0,
      truncated: rowsFollow(value),
    };
  // One row per kind; truncated when a line's count reached its bound.
  if (operation === "decisions.pending")
    return {
      rows: Array.isArray(value["kinds"]) ? value["kinds"].length : 0,
      truncated:
        Array.isArray(value["kinds"]) &&
        value["kinds"].some(
          (line) =>
            typeof line === "object" &&
            line !== null &&
            (line as Record<string, unknown>)["state"] === "counted" &&
            (line as Record<string, unknown>)["complete"] === false,
        ),
    };
  // Sources the answer covers (listed or unchanged); truncated when it
  // continues past the byte bound, a count is a lower bound, or the events
  // walk ended on a new revision.
  if (operation === "changes.since") {
    const sources = Array.isArray(value["sources"]) ? value["sources"] : [];
    const unchanged = Array.isArray(value["unchanged"]) ? value["unchanged"] : [];
    const events = (value["events"] ?? {}) as Record<string, unknown>;
    return {
      rows: sources.length + unchanged.length,
      truncated:
        value["next"] !== null ||
        sources.some(
          (line) =>
            typeof line === "object" &&
            line !== null &&
            Array.isArray((line as Record<string, unknown>)["cut"]) &&
            ((line as Record<string, unknown>)["cut"] as unknown[]).length > 0,
        ) ||
        (events["state"] === "counted" && events["complete"] === false),
    };
  }
  // Cards listed; truncated when more cards exist than the answer lists.
  // The upcoming view counts its bills and the cards it does not list; the
  // automation view its cards, truncated when it assessed nothing past a bound.
  if (operation === "card-settlements.debit-accounts" && value["view"] === "automation")
    return {
      rows: Array.isArray(value["cards"]) ? value["cards"].length : 0,
      truncated: value["candidatesTruncated"] === true || value["settingsTruncated"] === true,
    };
  if (operation === "card-settlements.debit-accounts")
    return {
      rows:
        value["view"] === "upcoming"
          ? (Array.isArray(value["bills"]) ? value["bills"].length : 0) +
            (Array.isArray(value["notListed"]) ? value["notListed"].length : 0)
          : Array.isArray(value["items"])
            ? value["items"].length
            : 0,
      truncated: value["cardsTruncated"] === true,
    };
  if (operation === "instruments.candidates" || operation === "accounts.candidates") {
    const items = Array.isArray(value["items"]) ? value["items"].length : 0;
    return {
      rows: items,
      truncated: typeof value["total"] === "number" && value["total"] > items,
    };
  }
  return { rows: 1, truncated: false };
}

/** The rows of a result's data: an array's length, a page's items, or one object. */
function countOf(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (data === null || data === undefined) return 0;
  if (typeof data !== "object") return 1;
  const record = data as Record<string, unknown>;
  if (Array.isArray(record["items"])) return record["items"].length;
  const first = Object.values(record).find((entry) => Array.isArray(entry));
  return Array.isArray(first) ? first.length : 1;
}

/**
 * One agent tool call (`agent-http` or `mcp`) through the chokepoint: a read
 * is recorded as `read` with its row count, a proposal by its own batch, a
 * refusal with the tool's closed code. A tool this deployment does not serve
 * (`null`) is not recorded.
 */
export async function auditedTool(
  context: ExecuteContext,
  operation: OperationName,
  run: (call: OperationCall) => Promise<ToolResult | null>,
): Promise<ToolResult | null> {
  return executeOperation(context, operation, run, {
    value: (result) => {
      if (result === null) return { result: "skip" };
      if (result.auditOutcome) return result.auditOutcome;
      if (result.status >= 200 && result.status < 300) {
        // A write tool whose writer recorded nothing answered an earlier
        // effect: an operations request re-sent under its key, named by the
        // operation id the service answered with.
        if (catalogueEntry(operation).quiet === "replayed") {
          const operationId = (result.body as { operationId?: unknown } | null)?.operationId;
          return {
            result: "replayed",
            targetRef:
              typeof operationId === "string" && /^op_[0-9a-f]{64}$/u.test(operationId)
                ? operationId
                : null,
          };
        }
        return { result: "read", ...toolRows(operation, result.body) };
      }
      const outcome = statusOutcome(result.status, result.body);
      const refs = (result.body as { refs?: unknown } | null)?.refs;
      // Only the operations tools' validation refusals carry schema paths
      // (`parseRequest`); every other tool's refs are not copied.
      return outcome.result === "refused" &&
        outcome.code === "invalid_request" &&
        operation.startsWith("ops.") &&
        Array.isArray(refs)
        ? {
            ...outcome,
            fields: refs
              .filter((ref): ref is string => typeof ref === "string")
              .map((ref) => (ref === "(body)" ? "body" : ref))
              .filter((ref) => FIELD.test(ref)),
          }
        : outcome;
    },
    error: recordedError,
  });
}

/**
 * Records a refusal that was thrown before any audited call ran (a transport
 * check), once, and never throws: the caller rethrows the error unchanged.
 */
export async function recordThrown(
  context: ExecuteContext,
  operation: OperationName,
  error: unknown,
): Promise<void> {
  if (alreadyRecorded(error)) return;
  await executeOperation(context, operation, () => Promise.reject(error), {
    value: () => ({ result: "skip" }),
    error: recordedError,
  }).catch(() => undefined);
}

/**
 * The closed code of an HTTP refusal the MCP transport answers itself, before
 * any message reaches a tool: a body that is not JSON or a bad protocol
 * header (400), a method it does not serve (405), a client that does not
 * accept JSON (406), a body over the bound (413), a body that is not JSON by
 * its media type (415).
 */
const MCP_TRANSPORT_CODES: Readonly<Record<number, string>> = {
  400: "invalid_body",
  405: "method_not_allowed",
  406: "not_acceptable",
  413: "request_too_large",
  415: "unsupported_media_type",
};

/**
 * Records a refusal the MCP transport answered with an HTTP status rather
 * than a JSON-RPC message, once, as `mcp.request`; never throws. JSON-RPC
 * answers (`200`, an unknown method or tool inside the envelope) and an
 * accepted notification (`202`) are the protocol's own and not recorded.
 * So is `404`: the 2026-07-28 revision answers a method the server does not
 * serve (an unknown one, or `ping`, which that revision does not have) with
 * the same `-32601` under that status, where the initialize-based revisions
 * answer it inside a `200`; no other `/mcp` answer is a `404`, as neither
 * transport keeps a session that could be missing.
 */
export async function recordTransportStatus(
  context: ExecuteContext,
  status: number,
): Promise<void> {
  if (status < 400 || status === 404) return;
  const failed = status >= 500;
  const code = MCP_TRANSPORT_CODES[status] ?? (failed ? "internal_error" : "request_refused");
  await executeOperation(context, "mcp.request", () => Promise.resolve(null), {
    value: () => ({ result: failed ? "failed" : "refused", code }),
    error: recordedError,
  }).catch(() => undefined);
}
